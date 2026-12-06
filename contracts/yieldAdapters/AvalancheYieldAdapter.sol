// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "./BaseYieldAdapter.sol";
import "../interfaces/IBenqiComptroller.sol";
import "../interfaces/IAaveV4Spoke.sol";
import "../library/AaveV4Logic.sol";

/**
 * @title IQiToken
 * @notice Minimal interface for BENQI ERC-20 lending markets (Compound v2 fork)
 */
interface IQiToken is IERC20 {
    function mint(uint256 mintAmount) external returns (uint256);
    function redeemUnderlying(uint256 redeemAmount) external returns (uint256);
    function underlying() external view returns (address);
    function balanceOfUnderlying(address owner) external returns (uint256);
    function getCash() external view returns (uint256);
}

/**
 * @title IQiAvax
 * @notice Minimal interface for BENQI's native AVAX lending market (`qiAVAX`)
 */
interface IQiAvax {
    function mint() external payable;
}

/**
 * @title IWAVAX
 * @notice Minimal WETH9-compatible wrapped native AVAX interface for optional native <-> Aave V4 routing
 */
interface IWAVAX is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 wad) external;
}

/**
 * @title AvalancheYieldAdapter
 * @notice Per-token yield router integrating Dexalot PortfolioMain on Avalanche C-Chain (43114)
 *         with both BENQI (`qiToken` / `qiAVAX`) and Aave V4 (`Spoke` / `Hub`) lending markets.
 * @dev Shares all Aave V4 Spoke/Hub reserve validation, liquidity, supply, and withdrawal logic
 *      with `AaveV4Adapter` via the internal `AaveV4Logic` library (zero extra runtime hop).
 *
 *      Avalanche C-Chain (43114) Reference Addresses:
 *      - BENQI Comptroller (Unitroller): 0x486Af39519B4Dc9a7fCcd318217352830E8AD9b4
 *      - QI Reward Token:                0x8729438EB15e2C8B576fCc6AeCdA6A148776C0F5
 *      - WAVAX:                          0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract AvalancheYieldAdapter is BaseYieldAdapter {
    using SafeERC20 for IERC20;

    /// @notice Contract version
    bytes32 public constant VERSION = bytes32("1.0.0");

    /// @notice Supported lending venues on Avalanche C-Chain
    enum Venue {
        NONE,
        BENQI,
        AAVE_V4
    }

    /// @notice Per-token yield routing configuration
    struct RouteConfig {
        /// @dev Active lending venue (`Venue.NONE` if unconfigured)
        Venue venue;
        /// @dev BENQI `qiToken` address when `venue == Venue.BENQI`, or Aave V4 `ISpoke` address when `venue == Venue.AAVE_V4`
        address target;
        /// @dev Aave V4 Spoke `reserveId` (unused for `Venue.BENQI`)
        uint256 reserveId;
    }

    /// @notice Per-token routing configuration (`address(0)` for native AVAX, or ERC-20 token address)
    mapping(address => RouteConfig) public tokenRoutes;

    /// @notice Reverse mapping tracking active BENQI `qiToken` addresses so `sweepToken` cannot touch staked shares
    mapping(address => bool) public isQiToken;

    /// @notice BENQI Comptroller contract used to claim QI and AVAX liquidity mining rewards
    IBenqiComptroller public comptroller;

    /// @notice Default Aave V4 Spoke contract used by convenience setter `setAaveV4Token`
    IAaveV4Spoke public defaultAaveV4Spoke;

    /// @notice Wrapped native AVAX (`WAVAX`) contract used only when native `AVAX` (`address(0)`) is routed to `Venue.AAVE_V4`
    IWAVAX public wavax;

    /// @notice Active BENQI `qiToken` markets tracked for targeted liquidity-mining reward claims
    address[] public supportedQiTokens;

    /// @notice Emitted when a token's yield venue, target contract, or Aave V4 reserveId is updated or disabled
    event TokenRouteUpdated(
        address indexed underlyingToken,
        Venue indexed venue,
        address indexed target,
        uint256 reserveId
    );
    /// @notice Emitted when the default Aave V4 Spoke address is updated
    event DefaultAaveV4SpokeUpdated(address indexed newDefaultSpoke);
    /// @notice Emitted when the WAVAX contract address is updated
    event WavaxUpdated(address indexed newWavax);

    /**
     * @notice Initializes the AvalancheYieldAdapter proxy
     * @param _portfolioMain Address of PortfolioMain on Avalanche C-Chain
     * @param _defaultAaveV4Spoke Optional default Aave V4 Spoke contract (`address(0)` if configured later)
     * @param _wavax Optional WAVAX contract (`address(0)` if native AVAX will only use BENQI)
     */
    function initialize(address _portfolioMain, address _defaultAaveV4Spoke, address _wavax) external initializer {
        __BaseYieldAdapter_init(_portfolioMain);
        defaultAaveV4Spoke = IAaveV4Spoke(_defaultAaveV4Spoke);
        wavax = IWAVAX(_wavax);
    }

    /**
     * @notice Whether this adapter natively stakes `address(0)` without requiring PortfolioMain to wrap first
     * @return bool Always `true` for AvalancheYieldAdapter
     */
    function supportsNative() public pure override returns (bool) {
        return true;
    }

    /**
     * @notice Checks whether a yield route (`BENQI` or `AAVE_V4`) is configured for `_token`
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @return bool True if `_token` has an active route
     */
    function isTokenSupported(address _token) public view override returns (bool) {
        return tokenRoutes[_token].venue != Venue.NONE;
    }

    /**
     * @notice Returns whether `_token` is an active BENQI `qiToken` share contract
     * @dev Prevents `BaseYieldAdapter.sweepToken` from extracting staked BENQI shares
     * @param _token Token address to check
     * @return bool True if `_token` is a tracked `qiToken`
     */
    function _isProtocolShare(address _token) internal view override returns (bool) {
        return isQiToken[_token];
    }

    /**
     * @notice Returns this adapter's total underlying balance (principal + accrued interest) for `_token`
     * @dev Non-view because BENQI's `balanceOfUnderlying` accrues interest on-chain;
     *      off-chain callers can use `callStatic.getTotalUnderlying(_token)` for a zero-gas read.
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @return uint256 Total underlying position in underlying token decimals (0 if unsupported)
     */
    function getTotalUnderlying(address _token) public override returns (uint256) {
        RouteConfig memory route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            return IQiToken(route.target).balanceOfUnderlying(address(this));
        }
        if (route.venue == Venue.AAVE_V4) {
            return AaveV4Logic.getTotalUnderlying(route.target, route.reserveId, address(this));
        }
        return 0;
    }

    /**
     * @notice Returns the unborrowed liquid cash available in the configured lending market for `_token`
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @return uint256 Available liquid underlying tokens in the configured venue (0 if unsupported)
     */
    function getAvailableLiquidity(address _token) public view override returns (uint256) {
        RouteConfig memory route = tokenRoutes[_token];
        if (route.venue == Venue.BENQI) {
            return IQiToken(route.target).getCash();
        }
        if (route.venue == Venue.AAVE_V4) {
            return AaveV4Logic.getAvailableLiquidity(route.target, route.reserveId);
        }
        return 0;
    }

    // -------------------------------------------------------------------------
    // Admin Configuration
    // -------------------------------------------------------------------------

    /**
     * @notice Updates the BENQI Comptroller contract used to claim QI and AVAX liquidity mining rewards
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Setting `address(0)` disables reward claiming.
     * @param _comptroller Address of the BENQI Unitroller/Comptroller contract
     */
    function setComptroller(address _comptroller) external onlyRole(DEFAULT_ADMIN_ROLE) {
        comptroller = IBenqiComptroller(_comptroller);
        emit RewardsControllerUpdated(_comptroller);
    }

    /**
     * @notice Updates the default Aave V4 Spoke contract used by `setAaveV4Token` and `setAaveV4Market`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Reverts on `address(0)`.
     * @param _defaultAaveV4Spoke Address of the default Aave V4 Spoke contract
     */
    function setDefaultAaveV4Spoke(address _defaultAaveV4Spoke) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_defaultAaveV4Spoke == address(0)) revert DexalotErrors.ZeroAddress();
        defaultAaveV4Spoke = IAaveV4Spoke(_defaultAaveV4Spoke);
        emit DefaultAaveV4SpokeUpdated(_defaultAaveV4Spoke);
    }

    /**
     * @notice Updates the `WAVAX` contract address used when native `AVAX` (`address(0)`) is routed to Aave V4
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`.
     *      OPERATIONAL RUNBOOK: NEVER clear (`address(0)`) or change `wavax` while native `AVAX` (`address(0)`)
     *      is routed to `Venue.AAVE_V4` (`tokenRoutes[address(0)].venue == Venue.AAVE_V4`), especially when
     *      `principalStaked[address(0)] > 0`—doing so causes `_withdrawAaveV4` / `onWithdraw` to revert because
     *      `wavax` is required to redeem from the Spoke and unwrap back to native AVAX. Always unwind, harvest,
     *      and `disableTokenRoute(address(0))` (or switch to `Venue.BENQI`) before modifying `wavax`.
     * @param _wavax Address of the WAVAX contract (`address(0)` if native AVAX will not use Aave V4)
     */
    function setWavax(address _wavax) external onlyRole(DEFAULT_ADMIN_ROLE) {
        wavax = IWAVAX(_wavax);
        emit WavaxUpdated(_wavax);
    }

    /**
     * @notice Routes `_underlyingToken` to a BENQI `qiToken` market (`qiAVAX` for `address(0)`)
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Switching away from an existing route requires
     *      `principalStaked[_underlyingToken] == 0`.
     *      Operational sequence when migrating an existing route: always run `harvestYield` before
     *      `withdrawPrincipalToPortfolio` -> `setBenqiMarket` so residual yield is not stranded in
     *      an old/frozen Aave V4 reserve.
     * @param _underlyingToken Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiToken Address of the corresponding BENQI `qiToken` market
     */
    function setBenqiMarket(address _underlyingToken, address _qiToken) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_qiToken == address(0)) revert DexalotErrors.ZeroAddress();

        RouteConfig memory prev = tokenRoutes[_underlyingToken];
        if (prev.venue != Venue.NONE && (prev.venue != Venue.BENQI || prev.target != _qiToken)) {
            if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
        }

        if (_underlyingToken != address(0) && IQiToken(_qiToken).underlying() != _underlyingToken) {
            revert YieldErrors.InvalidMarketConfiguration();
        }

        if (prev.venue == Venue.BENQI && prev.target != address(0) && prev.target != _qiToken) {
            isQiToken[prev.target] = false;
            _removeSupportedQiToken(prev.target);
        }

        if (!isQiToken[_qiToken]) {
            supportedQiTokens.push(_qiToken);
            isQiToken[_qiToken] = true;
        }
        tokenRoutes[_underlyingToken] = RouteConfig({venue: Venue.BENQI, target: _qiToken, reserveId: 0});

        emit MarketUpdated(_underlyingToken, _qiToken);
        emit TokenRouteUpdated(_underlyingToken, Venue.BENQI, _qiToken, 0);
    }

    /**
     * @notice Routes `_underlyingToken` to an explicit Aave V4 `(_spoke, _reserveId)` market
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Uses `defaultAaveV4Spoke` if `_spoke == address(0)`.
     *      Validates the reserve asset and rejects aliasing native `AVAX` (`address(0)`) and `WAVAX`
     *      onto the same Aave V4 `(spoke, reserveId)` position. Switching away from an existing route
     *      requires `principalStaked[_underlyingToken] == 0`.
     *      Operational sequence when migrating an existing route: always run `harvestYield` before
     *      `withdrawPrincipalToPortfolio` -> `setAaveV4Market` so residual yield is not stranded in
     *      an old/frozen reserve.
     * @param _underlyingToken Underlying ERC-20 address, or `address(0)` for native AVAX (auto-wrapped via `wavax`)
     * @param _spoke Target Aave V4 Spoke address (`address(0)` to use `defaultAaveV4Spoke`)
     * @param _reserveId Reserve ID on the target Aave V4 Spoke
     */
    function setAaveV4Market(
        address _underlyingToken,
        address _spoke,
        uint256 _reserveId
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        address targetSpoke = _spoke == address(0) ? address(defaultAaveV4Spoke) : _spoke;
        if (targetSpoke == address(0)) revert DexalotErrors.ZeroAddress();

        address expectedReserveAsset = _underlyingToken == address(0) ? address(wavax) : _underlyingToken;
        if (expectedReserveAsset == address(0)) revert YieldErrors.InvalidMarketConfiguration();

        RouteConfig memory prev = tokenRoutes[_underlyingToken];
        if (
            prev.venue != Venue.NONE &&
            (prev.venue != Venue.AAVE_V4 || prev.target != targetSpoke || prev.reserveId != _reserveId)
        ) {
            if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
        }

        AaveV4Logic.validateReserve(targetSpoke, _reserveId, expectedReserveAsset);
        _validateNoSharedAaveV4Alias(_underlyingToken, targetSpoke, _reserveId);

        if (prev.venue == Venue.BENQI && prev.target != address(0)) {
            isQiToken[prev.target] = false;
            _removeSupportedQiToken(prev.target);
        }

        tokenRoutes[_underlyingToken] = RouteConfig({venue: Venue.AAVE_V4, target: targetSpoke, reserveId: _reserveId});

        emit MarketUpdated(_underlyingToken, targetSpoke);
        emit TokenRouteUpdated(_underlyingToken, Venue.AAVE_V4, targetSpoke, _reserveId);
    }

    /**
     * @notice Convenience helper to route `_underlyingToken` to `defaultAaveV4Spoke` by looking up its `reserveId`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Rejects aliasing native `AVAX` (`address(0)`) and `WAVAX`
     *      onto the same Aave V4 `(spoke, reserveId)` position. Switching away from an existing route
     *      requires `principalStaked[_underlyingToken] == 0`.
     *      Operational sequence when migrating an existing route: always run `harvestYield` before
     *      `withdrawPrincipalToPortfolio` -> `setAaveV4Token` so residual yield is not stranded in
     *      an old/frozen reserve.
     * @param _underlyingToken Underlying ERC-20 address, or `address(0)` for native AVAX (auto-wrapped via `wavax`)
     */
    function setAaveV4Token(address _underlyingToken) external onlyRole(DEFAULT_ADMIN_ROLE) {
        address targetSpoke = address(defaultAaveV4Spoke);
        if (targetSpoke == address(0)) revert DexalotErrors.ZeroAddress();

        address expectedReserveAsset = _underlyingToken == address(0) ? address(wavax) : _underlyingToken;
        if (expectedReserveAsset == address(0)) revert YieldErrors.InvalidMarketConfiguration();

        uint256 reserveId = AaveV4Logic.findReserveId(targetSpoke, expectedReserveAsset);
        _validateNoSharedAaveV4Alias(_underlyingToken, targetSpoke, reserveId);

        RouteConfig memory prev = tokenRoutes[_underlyingToken];
        if (
            prev.venue != Venue.NONE &&
            (prev.venue != Venue.AAVE_V4 || prev.target != targetSpoke || prev.reserveId != reserveId)
        ) {
            if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
        }

        if (prev.venue == Venue.BENQI && prev.target != address(0)) {
            isQiToken[prev.target] = false;
            _removeSupportedQiToken(prev.target);
        }

        tokenRoutes[_underlyingToken] = RouteConfig({venue: Venue.AAVE_V4, target: targetSpoke, reserveId: reserveId});

        emit MarketUpdated(_underlyingToken, targetSpoke);
        emit TokenRouteUpdated(_underlyingToken, Venue.AAVE_V4, targetSpoke, reserveId);
    }

    /**
     * @notice Disables the active yield route for `_underlyingToken` once `principalStaked` is zero
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Intentionally checks only `principalStaked[_underlyingToken] == 0`
     *      (not external protocol balances) so third-party dust donations or impaired/paused markets can never DoS
     *      route disablement.
     *      Operational sequence: always run `harvestYield` before `withdrawPrincipalToPortfolio` ->
     *      `disableTokenRoute` to avoid stranding accrued yield in a non-tokenized Aave V4 reserve that may later
     *      be frozen.
     * @param _underlyingToken Underlying ERC-20 address, or `address(0)` for native AVAX
     */
    function disableTokenRoute(address _underlyingToken) external onlyRole(DEFAULT_ADMIN_ROLE) {
        RouteConfig memory prev = tokenRoutes[_underlyingToken];
        if (prev.venue != Venue.NONE) {
            if (principalStaked[_underlyingToken] != 0) revert YieldErrors.InvalidMarketConfiguration();
            if (prev.venue == Venue.BENQI && prev.target != address(0)) {
                isQiToken[prev.target] = false;
                _removeSupportedQiToken(prev.target);
            }
            delete tokenRoutes[_underlyingToken];
        }
        emit MarketUpdated(_underlyingToken, address(0));
        emit TokenRouteUpdated(_underlyingToken, Venue.NONE, address(0), 0);
    }

    // -------------------------------------------------------------------------
    // Core Supply & Withdraw Routing
    // -------------------------------------------------------------------------

    /**
     * @notice Routes a supply of `_amount` of `_token` to its configured venue (`BENQI` or `AAVE_V4`)
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _amount Amount of underlying asset to supply
     */
    function _supply(address _token, uint256 _amount) internal override {
        RouteConfig memory route = tokenRoutes[_token];
        if (route.venue == Venue.NONE) revert YieldErrors.TokenNotSupported(_token);

        if (route.venue == Venue.BENQI) {
            _supplyBenqi(_token, route.target, _amount);
        } else {
            _supplyAaveV4(_token, route.target, route.reserveId, _amount);
        }
    }

    /**
     * @notice Routes a withdrawal of `_amount` of `_token` from its configured venue (`BENQI` or `AAVE_V4`)
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount redeemed
     */
    function _withdraw(
        address _token,
        uint256 _amount,
        address _recipient
    ) internal override returns (uint256 withdrawn) {
        RouteConfig memory route = tokenRoutes[_token];
        if (route.venue == Venue.NONE) revert YieldErrors.TokenNotSupported(_token);

        if (route.venue == Venue.BENQI) {
            withdrawn = _withdrawBenqi(_token, route.target, _amount, _recipient);
        } else {
            withdrawn = _withdrawAaveV4(_token, route.target, route.reserveId, _amount, _recipient);
        }
    }

    // -------------------------------------------------------------------------
    // BENQI Execution Helpers
    // -------------------------------------------------------------------------

    /**
     * @notice Supplies `_amount` of `_token` into a BENQI `qiToken` / `qiAVAX` market and reconciles principal
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiTokenAddr Target BENQI `qiToken` address
     * @param _amount Amount of underlying asset to supply
     */
    function _supplyBenqi(address _token, address _qiTokenAddr, uint256 _amount) internal {
        uint256 preUnderlying = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));

        if (_token == address(0)) {
            IQiAvax(_qiTokenAddr).mint{value: _amount}();
        } else {
            IERC20(_token).forceApprove(_qiTokenAddr, _amount);
            uint256 status = IQiToken(_qiTokenAddr).mint(_amount);
            if (status != 0) revert YieldErrors.MintFailed(status);
        }

        uint256 postUnderlying = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));
        _recordPrincipalSupplied(_token, _amount, postUnderlying - preUnderlying);
    }

 /**
     * @notice Redeems up to `_amount` of `_token` from a BENQI `qiToken` / `qiAVAX` market and forwards to `_recipient`
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _qiTokenAddr Target BENQI `qiToken` address
     * @param _amount Requested underlying amount to redeem
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount received from BENQI
     */
    function _withdrawBenqi(
        address _token,
        address _qiTokenAddr,
        uint256 _amount,
        address _recipient
    ) internal returns (uint256 withdrawn) {
        uint256 available = IQiToken(_qiTokenAddr).balanceOfUnderlying(address(this));
        withdrawn = _amount > available ? available : _amount;
        if (withdrawn == 0) return 0;

        uint256 preBal = _getBalance(_token);

        uint256 status = IQiToken(_qiTokenAddr).redeemUnderlying(withdrawn);
        if (status != 0) revert YieldErrors.RedeemFailed(status);

        withdrawn = _getBalance(_token) - preBal;

        if (_recipient != address(this) && withdrawn > 0) {
            if (_token == address(0)) {
                _sendNative(_recipient, withdrawn);
            } else {
                IERC20(_token).safeTransfer(_recipient, withdrawn);
            }
        }

        emit Withdrawn(_token, withdrawn);
    }

    // -------------------------------------------------------------------------
    // Aave V4 Execution Helpers (via AaveV4Logic + optional AVAX <-> WAVAX)
    // -------------------------------------------------------------------------

    /**
     * @notice Supplies `_amount` of `_token` into an Aave V4 Spoke reserve and reconciles principal
     * @dev Auto-wraps native AVAX (`address(0)`) into `wavax` before supplying to Aave V4
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _spokeAddr Target Aave V4 Spoke address
     * @param _reserveId Reserve ID on the target Aave V4 Spoke
     * @param _amount Amount of underlying asset to supply
     */
    function _supplyAaveV4(address _token, address _spokeAddr, uint256 _reserveId, uint256 _amount) internal {
        address supplyAsset = _token;
        if (_token == address(0)) {
            IWAVAX w = wavax;
            if (address(w) == address(0)) revert DexalotErrors.ZeroAddress();
            w.deposit{value: _amount}();
            supplyAsset = address(w);
        }

        uint256 credited = AaveV4Logic.supply(_spokeAddr, _reserveId, supplyAsset, _amount);
        _recordPrincipalSupplied(_token, _amount, credited);
    }

    /**
     * @notice Withdraws up to `_amount` of `_token` from an Aave V4 Spoke reserve and forwards to `_recipient`
     * @dev Auto-unwraps `wavax` back into native AVAX when `_token == address(0)`
     * @param _token Underlying ERC-20 address, or `address(0)` for native AVAX
     * @param _spokeAddr Target Aave V4 Spoke address
     * @param _reserveId Reserve ID on the target Aave V4 Spoke
     * @param _amount Requested underlying amount to withdraw
     * @param _recipient Address receiving the redeemed funds
     * @return withdrawn Actual underlying amount withdrawn from Aave V4
     */
    function _withdrawAaveV4(
        address _token,
        address _spokeAddr,
        uint256 _reserveId,
        uint256 _amount,
        address _recipient
    ) internal returns (uint256 withdrawn) {
        address reserveAsset = _token == address(0) ? address(wavax) : _token;
        if (reserveAsset == address(0)) revert DexalotErrors.ZeroAddress();

        withdrawn = AaveV4Logic.withdraw(
            _spokeAddr,
            _reserveId,
            reserveAsset,
            _amount,
            principalStaked[_token],
            _recipient == portfolioMain
        );

        if (withdrawn == 0) return 0;

        if (_token == address(0)) {
            IWAVAX(reserveAsset).withdraw(withdrawn);
            if (_recipient != address(this)) {
                _sendNative(_recipient, withdrawn);
            }
        } else if (_recipient != address(this)) {
            IERC20(reserveAsset).safeTransfer(_recipient, withdrawn);
        }

        emit Withdrawn(_token, withdrawn);
    }

    /**
     * @dev Prevents native AVAX (`address(0)`) and `WAVAX` from sharing the same Aave V4
     *      `(spoke, reserveId)` position, which would alias `getTotalUnderlying` across
     *      separate `principalStaked` buckets.
     * @param _underlyingToken Token being configured (`address(0)` or ERC-20)
     * @param _spoke Target Aave V4 Spoke address
     * @param _reserveId Target Aave V4 reserve ID
     */
    function _validateNoSharedAaveV4Alias(address _underlyingToken, address _spoke, uint256 _reserveId) internal view {
        address wavaxAddr = address(wavax);
        if (_underlyingToken != address(0) && _underlyingToken != wavaxAddr) return;

        address aliasToken = _underlyingToken == address(0) ? wavaxAddr : address(0);
        RouteConfig memory aliasRoute = tokenRoutes[aliasToken];
        if (aliasRoute.venue == Venue.AAVE_V4 && aliasRoute.target == _spoke && aliasRoute.reserveId == _reserveId) {
            revert YieldErrors.InvalidMarketConfiguration();
        }
    }

    // -------------------------------------------------------------------------
    // BENQI Liquidity Mining Rewards
    // -------------------------------------------------------------------------

    /**
     * @notice Claims accrued BENQI liquidity mining rewards (QI and AVAX) from `comptroller`
     *         and sweeps them to `_recipient`
     * @dev Only callable by `DEFAULT_ADMIN_ROLE`. Rejects sweeping any actively routed underlying
     *      ERC-20 token or `qiToken` share contract as `_qiRewardToken`.
     *      OPERATIONAL RUNBOOK: Call `claimAndSweepBenqiRewards` BEFORE disabling or switching a BENQI route
     *      (`disableTokenRoute` / `setAaveV4Market` / `setAaveV4Token`) so `supportedQiTokens` still includes
     *      the market for targeted gas-bounded `claimReward(..., supportedQiTokens)` calls rather than falling
     *      back to Comptroller's global all-markets scan.
     * @param _qiRewardToken Address of the QI reward ERC-20 token (`address(0)` to sweep only native AVAX rewards)
     * @param _recipient Destination address receiving the claimed rewards
     */
    function claimAndSweepBenqiRewards(
        address _qiRewardToken,
        address _recipient
    ) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (_recipient == address(0)) revert DexalotErrors.ZeroAddress();
        IBenqiComptroller comp = comptroller;
        if (address(comp) == address(0)) revert DexalotErrors.ZeroAddress();

        if (_qiRewardToken != address(0) && (isTokenSupported(_qiRewardToken) || isQiToken[_qiRewardToken])) {
            revert YieldErrors.InvalidMarketConfiguration();
        }

        if (supportedQiTokens.length > 0) {
            try comp.claimReward(0, address(this), supportedQiTokens) {} catch {}
            try comp.claimReward(1, address(this), supportedQiTokens) {} catch {}
        } else {
            try comp.claimReward(0, address(this)) {} catch {}
            try comp.claimReward(1, address(this)) {} catch {}
        }

        if (_qiRewardToken != address(0)) {
            uint256 qiBalance = _getBalance(_qiRewardToken);
            if (qiBalance > 0) {
                IERC20(_qiRewardToken).safeTransfer(_recipient, qiBalance);
                emit RewardsClaimedAndSwept(_qiRewardToken, _recipient, qiBalance);
            }
        }

        uint256 avaxBalance = _getBalance(address(0));
        if (avaxBalance > 0) {
            _sendNative(_recipient, avaxBalance);
            emit RewardsClaimedAndSwept(address(0), _recipient, avaxBalance);
        }
    }

    /**
     * @dev Swap-and-pop helper to remove a `qiToken` from `supportedQiTokens` when disabled or re-routed
     * @param _qiToken Address of the `qiToken` to remove from `supportedQiTokens`
     */
    function _removeSupportedQiToken(address _qiToken) internal {
        uint256 len = supportedQiTokens.length;
        for (uint256 i = 0; i < len; ) {
            if (supportedQiTokens[i] == _qiToken) {
                supportedQiTokens[i] = supportedQiTokens[len - 1];
                supportedQiTokens.pop();
                break;
            }
            unchecked {
                ++i;
            }
        }
    }

    uint256[50] private __gap;
}
