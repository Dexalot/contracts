// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "./BaseYieldAdapter.sol";
import "../interfaces/IPoolAddressesProvider.sol";
import "../interfaces/IAaveV3Pool.sol";
import "../interfaces/IAaveRewardsController.sol";

/**
 * @title AaveAdapter
 * @notice ERC-20 yield adapter integrating Dexalot PortfolioMain with Aave V3 markets (e.g., Arbitrum One, Base, BSC).
 * @dev Design rationale — ERC-20 only (no `WrappedTokenGatewayV3`):
 *      On chains with `nativeDepositsRestricted == true` (Arbitrum One, Base), incoming native ETH deposits
 *      are wrapped into `WETH` inside `PortfolioMain.depositNative`, held as ERC-20 `WETH`, and only unwrapped
 *      upon withdrawal when `Options.UNWRAP` is requested. `AaveAdapter` interacts directly with
 *      `IAaveV3Pool` for `WETH` and all other ERC-20 reserves (`USDT`, `USDC`, etc.), avoiding the complexity
 *      and extra approval hops of Aave's `WrappedTokenGatewayV3`.
 *
 *      Canonical `PoolAddressesProvider` Reference Addresses:
 *      - Arbitrum One (42161): 0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb
 *      - Base (8453):          0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D
 *      - BNB Chain (56):       0xff75B6da14FfbbfD355Daf7a2731456b3562Ba6D
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract AaveAdapter is BaseYieldAdapter {
    using SafeERC20 for IERC20;

    /// @notice Contract version
    bytes32 public constant VERSION = bytes32("1.0.0");

    /// @dev Identifier key used by Aave V3 PoolAddressesProvider for the RewardsController contract
    bytes32 private constant INCENTIVES_CONTROLLER_ID = keccak256("INCENTIVES_CONTROLLER");

    /// @dev Canonical Aave V3 `ReserveConfiguration` bitmask for the reserve `paused` flag (bit 60)
    uint256 private constant AAVE_V3_PAUSED_MASK = 1 << 60;

    /// @notice Aave V3 PoolAddressesProvider registry contract
    IPoolAddressesProvider public addressesProvider;

    /// @notice Aave V3 Pool contract address resolved from `addressesProvider`
    IAaveV3Pool public aavePool;

    /// @notice Mapping from underlying ERC-20 token address (e.g., WETH, USDT) to rebasing Aave `aToken` address
    mapping(address => address) public tokenToAToken;

    /// @notice Aave V3 RewardsController contract used to claim protocol liquidity mining incentives
    IAaveRewardsController public rewardsController;

    /// @notice List of active Aave `aToken` addresses tracked for batch reward claiming
    address[] public supportedATokens;

    /// @notice Reverse mapping tracking active `aToken` addresses so `sweepToken` cannot touch staked shares
    mapping(address => bool) public isAToken;

    /**
     * @notice Initializes the AaveAdapter proxy by resolving `Pool` and `RewardsController` from `PoolAddressesProvider`
     * @param _portfolioMain Address of PortfolioMain
     * @param _addressesProvider Address of the Aave V3 PoolAddressesProvider for this network
     */
    function initialize(address _portfolioMain, address _addressesProvider) external initializer {
        if (_addressesProvider == address(0)) revert DexalotErrors.ZeroAddress();
        __BaseYieldAdapter_init(_portfolioMain);

        addressesProvider = IPoolAddressesProvider(_addressesProvider);

        address poolAddr = IPoolAddressesProvider(_addressesProvider).getPool();
        if (poolAddr == address(0)) revert DexalotErrors.ZeroAddress();
        aavePool = IAaveV3Pool(poolAddr);

        address incentivesAddr = IPoolAddressesProvider(_addressesProvider).getAddress(INCENTIVES_CONTROLLER_ID);
        if (incentivesAddr != address(0)) {
            rewardsController = IAaveRewardsController(incentivesAddr);
            emit RewardsControllerUpdated(incentivesAddr);
        }
    }

    /**
     * @notice Checks whether an Aave V3 reserve is enabled for `_token`
     * @param _token Underlying ERC-20 address
     * @return bool True if an `aToken` reserve is configured
     */
    function isTokenSupported(address _token) public view override returns (bool) {
        return tokenToAToken[_token] != address(0);
    }

    /**
     * @notice Returns whether `_token` is an active Aave V3 `aToken` share contract
     * @dev Prevents `BaseYieldAdapter.sweepToken` from extracting staked `aToken` shares
     * @param _token Token address to check
     * @return bool True if `_token` is a tracked `aToken`
     */
    function _isProtocolShare(address _token) internal view override returns (bool) {
        return isAToken[_token];
    }

    /**
     * @notice Returns this adapter's total underlying balance (principal + rebasing `aToken` yield)
     * @param _token Underlying ERC-20 address
     * @return uint256 Current `aToken` balance (1:1 with underlying asset)
     */
    function getTotalUnderlying(address _token) public view override returns (uint256) {
        address aTokenAddr = tokenToAToken[_token];
        if (aTokenAddr == address(0)) return 0;
        return _getBalance(aTokenAddr);
    }

    /**
     * @notice Returns the unborrowed liquid cash currently held by the Aave V3 `aToken` reserve
     * @dev Returns 0 if the reserve is unconfigured or paused on Aave V3
     * @param _token Underlying ERC-20 address
     * @return uint256 Available underlying cash in the Aave V3 reserve
     */
    function getAvailableLiquidity(address _token) public view override returns (uint256) {
        address aTokenAddr = tokenToAToken[_token];
        if (aTokenAddr == address(0)) return 0;
        if ((aavePool.getConfiguration(_token).data & AAVE_V3_PAUSED_MASK) != 0) return 0;
        return _getBalance(_token, aTokenAddr);
    }

    /**
     * @notice Enables or disables Aave V3 staking support for an underlying ERC-20 asset (including WETH)
     * @dev Queries `aavePool.getReserveData(_underlyingToken).aTokenAddress` to verify the reserve exists on Aave V3.
     *      Maintains `supportedATokens` so `claimAndSweepRewards` can claim incentives across all active reserves.
     *      Reverts if `_underlyingToken == address(0)` because native ETH is wrapped by `PortfolioMain`, or if
     *      disabling/replacing an active reserve that still has `principalStaked[_underlyingToken] != 0`.
     *
     *      OPERATIONAL RUNBOOK — Disabling or Replacing an Aave V3 Reserve:
     *      1. Call `PortfolioMain.setYieldStakeBps(symbol, 0)` and unwind via `withdrawPrincipalToPortfolio(_underlyingToken)`.
     *      2. Call `harvestYield(symbol)` BEFORE `setSupportedToken(_underlyingToken, false)` so residual rebasing
     *         `aToken` interest is redeemed and credited to `bridgeFeeCollected` while `tokenToAToken` is still mapped.
     *      3. Call `claimAndSweepRewards(recipient)` BEFORE `setSupportedToken(_underlyingToken, false)` because
     *         disabling removes `existingAToken` from `supportedATokens[]` (any unclaimed incentives after removal
     *         can still be recovered selectively via `claimReward([oldAToken], reward, type(uint256).max, recipient)`).
     *      4. Warning: Once `isAToken[existingAToken]` is cleared to `false`, `sweepToken(existingAToken, ...)` is no
     *         longer blocked—always harvest yield before disabling.
     * @param _underlyingToken Underlying ERC-20 address
     * @param _enabled True to enable the reserve, false to disable it
     */
    function setSupportedToken(address _underlyingToken, bool _enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_underlyingToken == address(0)) revert YieldErrors.InvalidMarketConfiguration();

        address existingAToken = tokenToAToken[_underlyingToken];

        if (_enabled) {
            address aTokenAddr = aavePool.getReserveData(_underlyingToken).aTokenAddress;
            if (aTokenAddr == address(0)) revert YieldErrors.InvalidMarketConfiguration();

            if (existingAToken == address(0)) {
                supportedATokens.push(aTokenAddr);
            } else if (existingAToken != aTokenAddr) {
                if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
                isAToken[existingAToken] = false;
                _removeSupportedAToken(existingAToken);
                supportedATokens.push(aTokenAddr);
            }

            isAToken[aTokenAddr] = true;
            tokenToAToken[_underlyingToken] = aTokenAddr;
            emit MarketUpdated(_underlyingToken, aTokenAddr);
        } else {
            if (existingAToken != address(0)) {
                if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
                isAToken[existingAToken] = false;
                _removeSupportedAToken(existingAToken);
                delete tokenToAToken[_underlyingToken];
            }
            emit MarketUpdated(_underlyingToken, address(0));
        }
    }

    /**
     * @notice Overrides or updates the Aave V3 RewardsController address for claiming liquidity mining incentives
     * @param _rewardsController Address of the Aave V3 RewardsController (`address(0)` to disable)
     */
    function setRewardsController(address _rewardsController) external onlyRole(DEFAULT_ADMIN_ROLE) {
        rewardsController = IAaveRewardsController(_rewardsController);
        emit RewardsControllerUpdated(_rewardsController);
    }

    /**
     * @notice Claims all accrued Aave V3 liquidity mining rewards across all supported `aToken` reserves
     *         and sends them directly to `_recipient`.
     * @dev Aave's `RewardsController.claimAllRewards` transfers all accrued reward tokens (e.g., ARB, OP, AVAX)
     *      directly to `_recipient` without touching `aToken` balances or staked user principal.
     * @param _recipient Destination address receiving the claimed rewards
     */
    function claimAndSweepRewards(address _recipient) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (_recipient == address(0)) revert DexalotErrors.ZeroAddress();
        if (address(rewardsController) == address(0)) revert DexalotErrors.ZeroAddress();
        if (supportedATokens.length == 0) return;

        (address[] memory rewardsList, uint256[] memory claimedAmounts) = rewardsController.claimAllRewards(
            supportedATokens,
            _recipient
        );

        uint256 len = rewardsList.length;
        for (uint256 i = 0; i < len; ) {
            if (claimedAmounts[i] > 0) {
                emit RewardsClaimedAndSwept(rewardsList[i], _recipient, claimedAmounts[i]);
            }
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Selectively claims a single `_reward` token across specified `_assets` (`aToken` addresses)
     *         and sends it directly to `_recipient`.
     * @dev Fallback when `claimAndSweepRewards` reverts due to an unrelated reward's `TransferStrategy`
     *      (e.g., temporary underfunding during emissions top-ups). Pass `type(uint256).max` for `_amount`
     *      to claim 100% of accrued `_reward`.
     * @param _assets Array of `aToken` addresses to claim rewards from
     * @param _reward Address of the specific reward token to claim
     * @param _amount Maximum amount of `_reward` to claim (`type(uint256).max` for all)
     * @param _recipient Destination address receiving the claimed reward
     */
    function claimReward(
        address[] calldata _assets,
        address _reward,
        uint256 _amount,
        address _recipient
    ) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (_recipient == address(0)) revert DexalotErrors.ZeroAddress();
        if (_reward == address(0)) revert DexalotErrors.ZeroAddress();
        if (address(rewardsController) == address(0)) revert DexalotErrors.ZeroAddress();
        if (_assets.length == 0) return;

        uint256 claimed = rewardsController.claimRewards(_assets, _amount, _recipient, _reward);
        if (claimed > 0) {
            emit RewardsClaimedAndSwept(_reward, _recipient, claimed);
        }
    }

    /**
     * @notice Supplies `_amount` of ERC-20 `_token` to Aave V3
     * @dev Sets allowance for `aavePool` to `_amount` via `forceApprove`, supplies to Aave V3,
     *      and delegates balance-increase verification and stateless rounding reconciliation to `_recordPrincipalSupplied`.
     * @param _token Underlying ERC-20 address
     * @param _amount Nominal amount to supply
     */
    function _supply(address _token, uint256 _amount) internal override {
        address aTokenAddr = tokenToAToken[_token];
        if (aTokenAddr == address(0)) revert YieldErrors.TokenNotSupported(_token);

        uint256 preAToken = _getBalance(aTokenAddr);
        IERC20 token = IERC20(_token);
        address poolAddr = address(aavePool);

        token.forceApprove(poolAddr, _amount);
        IAaveV3Pool(poolAddr).supply(_token, _amount, address(this), 0);

        uint256 postAToken = _getBalance(aTokenAddr);
        _recordPrincipalSupplied(_token, _amount, postAToken - preAToken);
    }

    /**
     * @notice Withdraws up to `_amount` of ERC-20 `_token` from Aave V3 directly to `_recipient`
     * @dev Clamps `_amount` to the adapter's `aToken` balance (`available`) if Aave's scaled-balance
     *      (`rayMul`/`rayDiv`) rounding leaves `available` slightly below `_amount`, preventing dust
     *      rounding from reverting redemptions. Falls back to `type(uint256).max` when withdrawing
     *      principal to `portfolioMain` with no unharvested yield above `principalStaked[_token] + 1`.
     * @param _token Underlying ERC-20 address
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the withdrawn funds
     * @return withdrawn Actual underlying amount withdrawn from Aave V3
     */
    function _withdraw(
        address _token,
        uint256 _amount,
        address _recipient
    ) internal override returns (uint256 withdrawn) {
        address aTokenAddr = tokenToAToken[_token];
        if (aTokenAddr == address(0)) revert YieldErrors.TokenNotSupported(_token);

        uint256 available = _getBalance(aTokenAddr);
        if (_amount > available) {
            _amount = available;
        }
        if (_amount == 0) return 0;

        try aavePool.withdraw(_token, _amount, _recipient) returns (uint256 w) {
            withdrawn = w;
        } catch (bytes memory reason) {
            // Only withdraw max if no unharvested yield exists above principal (safe against index > 2 RAY)
            // and the pool actually has enough liquid cash (avoids a guaranteed-failing second call on illiquidity)
            if (
                _recipient == portfolioMain &&
                available <= principalStaked[_token] + 1 &&
                getAvailableLiquidity(_token) >= available
            ) {
                withdrawn = aavePool.withdraw(_token, type(uint256).max, _recipient);
            } else {
                assembly {
                    revert(add(reason, 0x20), mload(reason))
                }
            }
        }
        emit Withdrawn(_token, withdrawn);
    }

    /**
     * @dev Swap-and-pop helper to remove an `aToken` from `supportedATokens` when disabled
     * @param _aToken Address of the `aToken` to remove from `supportedATokens`
     */
    function _removeSupportedAToken(address _aToken) internal {
        uint256 len = supportedATokens.length;
        for (uint256 i = 0; i < len; ) {
            if (supportedATokens[i] == _aToken) {
                supportedATokens[i] = supportedATokens[len - 1];
                supportedATokens.pop();
                break;
            }
            unchecked {
                ++i;
            }
        }
    }

    uint256[50] private __gap;
}
