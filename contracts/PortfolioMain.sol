// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.17;

import "@openzeppelin/contracts-upgradeable/token/ERC20/utils/SafeERC20Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/IERC20MetadataUpgradeable.sol";

import "./Portfolio.sol";
import "./interfaces/ITradePairs.sol";
import "./interfaces/IPortfolioMain.sol";
import "./interfaces/IBannedAccounts.sol";
import "./interfaces/IWrappedToken.sol";
import "./interfaces/IYieldAdapter.sol";

/**
 * @title Mainnet Portfolio
 * @notice Host-chain custody gateway for deposits into Dexalot L1 and withdrawals back to users' wallets.
 * @dev Locks user deposits on the host chain (wrapping native gas tokens into `wrappedNative` when
 *      `nativeDepositsRestricted` is enabled), forwards cross-chain deposit messages through
 *      `portfolioBridge`, and releases funds upon `Tx.WITHDRAW` messages from Dexalot L1.
 *      Uses a Keeper-Driven Vault Buffer model when an external `IYieldAdapter` (e.g., BENQI, Aave V3, Aave V4)
 *      is configured:
 *      - User deposits remain idle in `PortfolioMain` (zero lending-protocol gas or revert surface on deposit)
 *        until `KEEPER_ROLE` / `DEFAULT_ADMIN_ROLE` rebalances toward `yieldStakeBps`.
 *      - DESIGN CHOICE (FIFO Idle-First Withdrawal Waterfall): User withdrawals consume idle user reserves
 *        first (`_quantity <= idle` settles directly from `PortfolioMain` with zero external lending-pool
 *        calls, zero `try/catch` gas cushions, and zero low-gas or flash-loan timing vectors) and invoke
 *        `yieldAdapter.onWithdraw` strictly for any mandatory `shortfall = _quantity - idle` while keeping
 *        `bridgeFeeCollected` isolated and redeemable only by `DEFAULT_ADMIN_ROLE`. During external lending
 *        market illiquidity (`poolLiquidity < staked`), early withdrawals `<= idle` intentionally consume
 *        the hot idle buffer while idle replenishment and emergency liquidity rescues are handled
 *        asynchronously by `KEEPER_ROLE` (`rebalanceYield`) and `DEFAULT_ADMIN_ROLE` (`setYieldStakeBps(0)`,
 *        `withdrawPrincipalToPortfolio`), bounded on L1 by `DelayedTransfers` and `AuctionMode`.
 *      `ExchangeMain` requires `DEFAULT_ADMIN_ROLE` on `PortfolioMain` to manage token and parameter updates.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract PortfolioMain is Portfolio, IPortfolioMain {
    using EnumerableSetUpgradeable for EnumerableSetUpgradeable.Bytes32Set;
    using SafeERC20Upgradeable for IERC20Upgradeable;

    // version
    bytes32 public constant VERSION = bytes32("3.0.0");

    // bytes32 symbols to ERC20 token map
    mapping(bytes32 => IERC20Upgradeable) public tokenMap;

    // bytes32 symbols to amount of bridge fee collected
    mapping(bytes32 => uint256) public bridgeFeeCollected;
    // contract address that we trust to perform limited functions like deposit DD symbol
    mapping(address => bool) public trustedContracts; // Obsolete as of 11/25/2026, use ON_BEHALF_ROLE instead
    // contract address to integrator organization name
    mapping(address => string) public trustedContractToIntegrator; // Obsolete as of 11/25/2026

    // banned accounts contract address set externally with setBannedAccounts as part of deployment
    IBannedAccounts internal bannedAccounts;
    uint8 public minDepositMultiplier;
    bool public nativeDepositsRestricted;
    bytes32 public wrappedNative;

    // Yield adapter contract for staking idle user reserves (e.g., Benqi/Aave V4 on AVAX, Aave V3/V4 on Arbitrum & Base)
    IYieldAdapter public yieldAdapter;
    bytes32 public constant ON_BEHALF_ROLE = keccak256("ON_BEHALF_ROLE");

    /**
     * @notice  Initializes the PortfolioMain contract
     * @param   _native  Symbol of the native token
     * @param   _chainId  Current chainId of the Portfolio
     */
    function initialize(bytes32 _native, uint32 _chainId) public override initializer {
        Portfolio.initialize(_native, _chainId);
        minDepositMultiplier = 19; // 19/10 1.9 times
        // Always Add native with 0 Bridge Fee and 0.01 gasSwapRatio (1 AVAX for 1 ALOT)
        // This value will be adjusted periodically
        TokenDetails memory details = TokenDetails(
            18,
            address(0),
            ITradePairs.AuctionMode.OFF, // Auction Mode is ignored as it is irrelevant in the Mainnet
            _chainId,
            18,
            native,
            bytes32(0),
            native,
            false,
            0
        );
        _addToken(details, 0, 1e16);
    }

    modifier onlyYieldAdapter() {
        _onlyYieldAdapter();
        _;
    }

    /**
     * @notice  Receive function to receive native tokens
     * @dev     If sender is the yieldAdapter or wrappedNative token, do not process as a deposit
     *          since it is a withdrawal from the adapter or wrappedNative token
     */
    function _handleReceive() internal override {
        // Check wrappedNative first to avoid a cold SLOAD of yieldAdapter under 2,300-gas reentrancy (unwrap via transfer)
        if (wrappedNative != 0 && msg.sender == address(tokenMap[wrappedNative])) return;
        if (msg.sender == address(yieldAdapter)) return;
        super._handleReceive();
    }

    /**
     * @notice  Adds the given token to the portfolio
     * @dev     Only callable by admin.
     * We don't allow tokens with the same symbols but different addresses.
     * Native symbol is also added by default with 0 address.
     * @param   _symbol  Symbol of the token
     * @param   _tokenAddress  Address of the token
     * @param   _decimals  Decimals of the token on this chain
     * @param   _l1Decimals  Decimals of the token on Dexalot L1 (subnet)
     * @param   _fee  Bridge Fee
     * @param   _gasSwapRatio  Amount of token to swap per ALOT
     */
    function addToken(
        bytes32 _symbol,
        address _tokenAddress,
        uint8 _decimals,
        uint8 _l1Decimals,
        uint256 _fee,
        uint256 _gasSwapRatio
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        TokenDetails memory details = TokenDetails(
            _decimals,
            _tokenAddress,
            // Auction Mode is ignored as it is irrelevant in the Mainnet
            ITradePairs.AuctionMode.OFF,
            //always add with the chain id of the Portfolio
            chainId,
            _l1Decimals,
            _symbol, //symbol
            bytes32(0), //symbolId
            _symbol, //sourceChainSymbol, it is always equal to symbol for PortfolioMain
            false,
            0
        );

        _addToken(details, _fee, _gasSwapRatio);
        if (_symbol == native) {
            nativeDepositsRestricted = false;
        }
    }

    /**
     * @notice  Internal function that implements the token addition
     * @dev     The token is not added to the PortfolioBridgeMain unlike in the Dexalot L1(subnet)
     * Sample Token List in PortfolioMain:      * Symbol, SymbolId, Decimals, address, auction mode (43114: Avalanche C-ChainId)      * ALOT ALOT43114 18 0x5FbDB2315678afecb367f032d93F642f64180aa3 0 (Avalanche ALOT)      * AVAX AVAX43114 18 0x0000000000000000000000000000000000000000 0 (Avalanche Native AVAX)      * BTC.b BTC.b43114 8 0x59b670e9fA9D0A427751Af201D676719a970857b 0      * DEG DEG43114 18 0x99bbA657f2BbC93c02D617f8bA121cB8Fc104Acf 2      * LOST LOST43114 18 0x162A433068F51e18b7d13932F27e66a3f99E6890 0      * SLIME SLIME43114 18 0x2B0d36FACD61B71CC05ab8F3D2355ec3631C0dd5 0      * USDC USDC43114 6 0xD5ac451B0c50B9476107823Af206eD814a2e2580 0      * USDt USDt43114 6 0x38a024C0b412B9d1db8BC398140D00F5Af3093D4 0      * @param   _details  Token Details
     * @param   _fee  Bridge Fee
     * @param   _gasSwapRatio  Amount of token to swap per ALOT
     */
    function _addToken(TokenDetails memory _details, uint256 _fee, uint256 _gasSwapRatio) internal override {
        super._addToken(_details, _fee, _gasSwapRatio);
        // Tokens can't be used to swap gas by default
        _setBridgeParam(_details.symbol, _fee, _gasSwapRatio, _details.symbol == bytes32("ALOT"));
        if (_details.symbol != native) {
            _checkNonZero(_details.tokenAddress);
            IERC20MetadataUpgradeable assetIERC20 = IERC20MetadataUpgradeable(_details.tokenAddress);
            if (UtilsLibrary.stringToBytes32(assetIERC20.symbol()) != _details.symbol) {
                revert PortfolioErrors.TokenSymbolMismatch();
            }
            if (assetIERC20.decimals() != _details.decimals) {
                revert PortfolioErrors.TokenDecimalsMismatch();
            }
            tokenMap[_details.symbol] = IERC20MetadataUpgradeable(_details.tokenAddress);
        }
    }

    /**
     * @notice  Removes the given token from the portfolio. Native token removal is allowed if only the wrapped
     *          version of the token needs to be supported.
     * @dev     Only callable by admin when the portfolio is paused. Verifies zero balance and zero staked
     *          principal in `yieldAdapter` (and revokes any outstanding ERC-20 allowance) before removal.
     *          Admin should harvest any accrued yield via `yieldAdapter.harvestYield(_symbol)` before
     *          removing the token or replacing the adapter.
     *          Always removes the token on this contract's local `chainId`.
     * @param   _symbol  Symbol of the token
     * @param   _chainId  Unused chainId parameter (kept for interface compatibility; uses local `chainId`)
     */
    function _removeToken(bytes32 _symbol, uint32 _chainId) internal virtual override {
        _chainId; // silence unused variable warning
        TokenDetails storage tokenDetails = tokenDetailsMap[_symbol];
        if (tokenDetails.symbol != bytes32(0)) {
            IERC20Upgradeable token = tokenMap[_symbol];
            bool isNative = (_symbol == native);
            address assetAddr = isNative ? address(0) : address(token);
            uint256 bal = UtilsLibrary.getBalance(assetAddr, address(this));
            IYieldAdapter adapter = yieldAdapter;
            if (address(adapter) != address(0)) {
                if (adapter.principalStaked(assetAddr) != 0) {
                    revert DexalotErrors.NonZeroBalance();
                }
            }
            if (bal != 0) {
                revert DexalotErrors.NonZeroBalance();
            }
            // If native is removed, native deposits gets restricted by default
            if (isNative) {
                nativeDepositsRestricted = true;
            } else {
                // Revoke any outstanding yieldAdapter allowance before removing token from tokenMap
                if (address(adapter) != address(0) && token.allowance(address(this), address(adapter)) > 0) {
                    token.safeApprove(address(adapter), 0);
                }
                // Native doesn't exist in tokenMap as it is not an ERC20
                delete (tokenMap[_symbol]);
            }
        }
        super._removeToken(_symbol, chainId); // Can only remove the local chain's tokens in the mainnet
    }
    /**
     * @notice  Frontend function to get the ERC20 token
     * @param   _symbol  Symbol of the token
     * @return  IERC20Upgradeable  ERC20 token
     */
    function getToken(bytes32 _symbol) external view override returns (IERC20Upgradeable) {
        return tokenMap[_symbol];
    }

    /**
     * @notice  Deposits native gas tokens into the portfolio and bridges them to Dexalot L1 (subnet)
     * @dev     If `nativeDepositsRestricted` is true, wraps the incoming native deposit into `wrappedNative`
     *          before bridging. Refunds any truncation dust back to `_from`.
     * @param   _from  Address of the depositor
     * @param   _bridge  Enum for bridge type
     */
    function depositNative(
        address payable _from,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable override whenNotPaused nonReentrant {
        if (_from != msg.sender && msg.sender != address(this) && !hasRole(ON_BEHALF_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedSender(); // calls made by super.receive()
        }
        if (_from == address(0)) revert DexalotErrors.ZeroAddress();
        TokenDetails storage tokenDetails = tokenDetailsMap[nativeDepositsRestricted ? wrappedNative : native];
        uint256 nativeBridgeFee = getNativeBridgeFee(_bridge);
        if (msg.value < nativeBridgeFee) revert PortfolioErrors.InsufficientNativeBridgeFee();

        uint256 quantity = UtilsLibrary.truncateQuantity(
            msg.value - nativeBridgeFee,
            tokenDetails.decimals,
            tokenDetails.l1Decimals
        );

        // Refund truncation dust before bridging so idle excludes refundable dust
        if (msg.value - quantity - nativeBridgeFee > 0) {
            _sendNative(_from, msg.value - quantity - nativeBridgeFee);
        }

        if (nativeDepositsRestricted) {
            if (wrappedNative == bytes32(0)) revert PortfolioErrors.NativeDepositsNotSupported();
            IWrappedToken(address(tokenMap[wrappedNative])).deposit{value: quantity}();
        }

        _deposit(
            _from,
            tokenDetails.symbol,
            quantity,
            _bridge,
            tokenDetails.decimals,
            tokenDetails.l1Decimals,
            nativeBridgeFee
        );
    }

    /**
     * @notice  Allows deposits from _from address or privilaged contracts on behalf of a given _from address
     * @dev     Used by Dexalot's Vesting Contracts.
     * @param   _from  Address to be credited with the deposit amount
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of token to deposit
     * @param   _bridge  Enum for bridge type
     */
    function depositToken(
        address _from,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable override whenNotPaused nonReentrant {
        if (_from != msg.sender && !hasRole(ON_BEHALF_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedSender();
        }
        if (_from == address(0)) revert DexalotErrors.ZeroAddress();
        TokenDetails storage tokenDetails = tokenDetailsMap[_symbol];
        if (tokenDetails.symbol == bytes32(0)) revert DexalotErrors.TokenNotSupported();
        IERC20Upgradeable token = tokenMap[_symbol];
        if (_quantity > token.balanceOf(msg.sender)) revert DexalotErrors.InsufficientBalance();

        // Truncate quantity if l1Decimals < decimals
        _quantity = UtilsLibrary.truncateQuantity(_quantity, tokenDetails.decimals, tokenDetails.l1Decimals);

        token.safeTransferFrom(msg.sender, address(this), _quantity);
        _deposit(_from, _symbol, _quantity, _bridge, tokenDetails.decimals, tokenDetails.l1Decimals, msg.value);
    }

    /**
     * @notice  Returns the default bridge provider configured on PortfolioBridge
     * @return  IPortfolioBridge.BridgeProvider  Default bridge provider enum
     */
    function getDefaultBridgeProvider() external view override returns (IPortfolioBridge.BridgeProvider) {
        return portfolioBridge.getDefaultBridgeProvider();
    }

    /**
     * @notice  Returns the native bridge fee for the given bridge and default destination chain (Dexalot L1)
     * @dev     If the user pays the fee, it returns the fee, otherwise returns 0
     * @param   _bridge  Enum for bridge type
     * @return  uint256  Bridge fee
     */
    function getNativeBridgeFee(IPortfolioBridge.BridgeProvider _bridge) public view returns (uint256) {
        uint32 defaultChain = portfolioBridge.getDefaultDestinationChain();
        if (portfolioBridge.userPaysFee(defaultChain, _bridge)) {
            // symbol, quantity, sender, options are unused in PortfolioBridgeMain, so passing empty values
            return getBridgeFee(_bridge, defaultChain, bytes32(0), 0, address(0), bytes1(0));
        }
        return 0;
    }

    /**
     * @notice  Internal helper that validates deposit constraints and bridges the deposit to Dexalot L1
     * @dev     Leaves net deposited funds safely idle in `PortfolioMain`; periodic staking toward
     *          `yieldStakeBps` is executed asynchronously by `KEEPER_ROLE` / `DEFAULT_ADMIN_ROLE`
     *          via `yieldAdapter.rebalanceYield(_symbol)`.
     * @param   _from  Address credited on Dexalot L1
     * @param   _symbol  Symbol of the deposited token
     * @param   _quantity  Deposit amount in local token decimals
     * @param   _bridge  Enum for bridge type
     * @param   _fromDecimals  Decimals of the token on this chain
     * @param   _toDecimals  Decimals of the token on Dexalot L1 (subnet)
     * @param   _nativeBridgeFee  Native fee forwarded to `portfolioBridge`
     */
    function _deposit(
        address _from,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge,
        uint8 _fromDecimals,
        uint8 _toDecimals,
        uint256 _nativeBridgeFee
    ) private {
        if (!allowDeposit) revert PortfolioErrors.DepositsPaused();
        if (_quantity <= getMinDepositAmount(_symbol)) revert PortfolioErrors.DepositBelowMinimum();
        if (bannedAccounts.isBanned(_from)) revert PortfolioErrors.AccountBanned();
        {
            uint256 fee = bridgeParams[_symbol].fee;
            if (fee > 0) {
                bridgeFeeCollected[_symbol] += fee;
            }
            _emitPortfolioEvent(_from, _symbol, _quantity, fee, Tx.DEPOSIT);
            _quantity -= fee;
        }
        // Nonce to be assigned in PBridge
        portfolioBridge.sendXChainMessage{value: _nativeBridgeFee}(
            portfolioBridge.getDefaultDestinationChain(),
            _bridge,
            XFER(
                0,
                Tx.DEPOSIT,
                UtilsLibrary.addressToBytes32(_from),
                _symbol,
                _scaleQuantity(_quantity, _fromDecimals, _toDecimals),
                block.timestamp,
                bytes18(0)
            ),
            _from
        );
    }

    /**
     * @notice Ensures `PortfolioMain` holds sufficient user liquidity for an outgoing withdrawal
     * @dev DESIGN CHOICE — Strict FIFO Idle-First Waterfall (No Synchronous Impaired-Pool Pro-Rata):
     *      Excludes `bridgeFeeCollected[_symbol]` from idle user liquidity and settles withdrawals strictly
     *      from `idle` first, calling `yieldAdapter.onWithdraw` only for mandatory `shortfall = _quantity - idle`:
     *      - Idle fast path (`_quantity <= idle`): returns immediately with zero external calls, zero
     *        `yieldAdapter` SLOADs, and zero exposure to external lending-pool reverts, spot-liquidity
     *        flash-loan manipulation, or permissionless relayer gas-starvation vectors.
     *      - Mandatory shortfall path (`_quantity > idle`): calls `yieldAdapter.onWithdraw(tokenAddr, shortfall)`
     *        directly with full available gas (no `try/catch` or `reserveGas` heuristics). If relayer gas is
     *        under-provisioned or external pool cash is temporarily below `shortfall`, the transaction reverts
     *        cleanly so the cross-chain withdrawal message remains unconsumed on the bridge for retry once
     *        liquidity is restored.
     *      - Operational impairment management: As a 1:1 custody vault (not a floating-NAV share vault),
     *        allowing `_quantity <= idle` withdrawals to consume the hot buffer during external pool
     *        utilization spikes is an intentional trade-off for deterministic cross-chain liveness and
     *        simplicity. Buffer replenishment and shared-pool liquidity rescues are executed asynchronously
     *        in dedicated host-chain transactions via `KEEPER_ROLE` (`rebalanceYield`) and `DEFAULT_ADMIN_ROLE`
     *        (`setYieldStakeBps(0)`, `pause`, `withdrawPrincipalToPortfolio`), paired with Dexalot L1
     *        `DelayedTransfers` thresholds/volume caps and `AuctionMode`.
     *      - Rounding-dust reconciliation: reverts with `YieldWithdrawalShortfall` if `shortfall - withdrawn`
     *        exceeds `UtilsLibrary.maxRoundingDust(decimals)`. Within tolerance, covers the rounding dust from
     *        `bridgeFeeCollected[_symbol]` first (pre-seedable via `fundBridgeFeeBuffer`) so users receive
     *        100% payout, deducting only any uncovered remainder from `actualQuantity`.
     * @param _symbol Symbol of the token being withdrawn
     * @param _quantity Requested withdrawal amount
     * @return actualQuantity Effective payout amount after accounting for any uncovered rounding dust
     */
    function _ensureLiquidity(bytes32 _symbol, uint256 _quantity) private returns (uint256 actualQuantity) {
        actualQuantity = _quantity;
        address tokenAddr = _symbol == native ? address(0) : address(tokenMap[_symbol]);

        uint256 fees = bridgeFeeCollected[_symbol];
        uint256 bal = UtilsLibrary.getBalance(tokenAddr, address(this));
        uint256 idle = bal > fees ? bal - fees : 0;

        if (_quantity <= idle) {
            return actualQuantity;
        }

        uint256 shortfall = _quantity - idle;
        IYieldAdapter adapter = yieldAdapter;
        // DESIGN CHOICE: Always redeem mandatory `shortfall` from `yieldAdapter` whenever `principalStaked > 0`
        // rather than short-circuiting `shortfall <= maxDust` into `bridgeFeeCollected` before calling `onWithdraw`.
        // Short-circuiting before `onWithdraw` would spend protocol bridge fees on healthy pools and leave
        // `principalStaked` permanently out of sync with L1 balances. `bridgeFeeCollected` dust coverage below
        // is strictly reserved for post-redemption lending-pool rounding deficits (or post-unwind dust when
        // `principalStaked == 0`); if an external pool is temporarily paused, the withdrawal reverts cleanly for retry.
        uint256 withdrawn = (address(adapter) != address(0) && adapter.principalStaked(tokenAddr) > 0)
            ? adapter.onWithdraw(tokenAddr, shortfall)
            : 0;

        // Intentionally allows `bridgeFeeCollected` to cover dust <= maxDust even when `withdrawn == 0`
        // so terminal dust withdrawals can always settle. Repeated micro-withdrawal siphoning is
        // economically infeasible because bridge fees and gas costs vastly exceed `maxDust` per tx.
        if (shortfall > withdrawn) {
            uint256 dust = shortfall - withdrawn;
            uint256 maxDust = UtilsLibrary.maxRoundingDust(tokenDetailsMap[_symbol].decimals);
            if (dust > maxDust) {
                revert PortfolioErrors.YieldWithdrawalShortfall();
            }
            // Cover dust from collected bridge fees / yield / admin buffer first so users receive 100% payout
            if (fees >= dust) {
                bridgeFeeCollected[_symbol] = fees - dust;
            } else {
                if (fees > 0) {
                    bridgeFeeCollected[_symbol] = 0;
                }
                actualQuantity -= (dust - fees);
            }
        }
    }

    /**
     * @notice  Sets the bridge provider fee & gasSwapRatio per ALOT for the given token and usedForGasSwap flag
     * @dev     Called by PortfolioSub.initialize() as well as setBridgeParam().
     *          We can never set a token gasSwapRatio to 0 in the mainnet.
     *          Because we want users to deposit more than what's going to be swapped out for them to end up
     *          with a portion of their token in their Dexalot L1(subnet) portfolio after the swap, `gasSwapRatio`
     *          is updated daily with an offchain app using current market prices (except ALOT which is always 1:1).
     * @param   _symbol  Symbol of the token
     * @param   _fee  Fee to be set
     * @param   _gasSwapRatio  Amount of token to swap per ALOT. Used to control min deposit amount in the mainnet
     * @param   _usedForGasSwap  Unused in mainnet (always overridden to `false`)
     */
    function _setBridgeParam(
        bytes32 _symbol,
        uint256 _fee,
        uint256 _gasSwapRatio,
        bool _usedForGasSwap
    ) internal override {
        _usedForGasSwap; // silence unused variable warning
        if (_gasSwapRatio == 0) revert PortfolioErrors.InvalidGasSwapRatio();

        TokenDetails storage token = tokenDetailsMap[_symbol];
        // Ensure fee is correctly scaled if l1Decimals < decimals
        if (token.l1Decimals < token.decimals) {
            if (_fee % 10 ** (token.decimals - token.l1Decimals) != 0) {
                revert PortfolioErrors.InvalidBridgeParamDecimals();
            }
        }
        super._setBridgeParam(_symbol, _fee, _gasSwapRatio, false);
    }

    /**
     * @notice  Minimum Transaction Amount in deposits
     * @dev     The user has to have at least 1.9 as much for bridge fee (if set) + any potential gas token swap
     * For ALOT this will be 1.9 by default, so we are allowing 2 ALOT to be deposited easily
     * @param   _symbol  Symbol of the token
     * @return  uint256  Minimum DepositAmount
     */
    function getMinDepositAmount(bytes32 _symbol) public view override returns (uint256) {
        BridgeParams storage bridgeParam = bridgeParams[_symbol];
        return ((bridgeParam.fee + bridgeParam.gasSwapRatio) * minDepositMultiplier) / 10;
    }

    /**
     * @notice  Sets the minimum deposit multiplier
     * @dev     The multiplier entered will always be divided by 10
     * @param   _minDepositMultiplier  Multiplier for minimum deposits
     */
    function setMinDepositMultiplier(uint8 _minDepositMultiplier) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_minDepositMultiplier < 10) revert PortfolioErrors.InvalidMinDepositMultiplier(); // min 10 ==> 10/10
        emit ParameterUpdated(bytes32("PortfolioMain"), "P-MINDEP-MULT", minDepositMultiplier, _minDepositMultiplier);
        minDepositMultiplier = _minDepositMultiplier;
    }

    /**
     * @notice  List of Minimum Deposit Amounts
     * @dev     The user has to have at least 1.9 as much for bridge fee (if set) + any potential gas token swap
     * @return  tokens   Array of registered token symbols
     * @return  amounts  Array of corresponding minimum deposit amounts
     */
    function getMinDepositAmounts() external view returns (bytes32[] memory tokens, uint256[] memory amounts) {
        uint256 len = tokenList.length();
        tokens = new bytes32[](len);
        amounts = new uint256[](len);

        for (uint256 i = 0; i < len; ++i) {
            bytes32 sym = tokenList.at(i);
            tokens[i] = sym;
            amounts[i] = getMinDepositAmount(sym);
        }
    }

    /**
     * @notice  Sets banned accounts contract address
     * @param   _address  Address of the banned accounts contract
     */
    function setBannedAccounts(address _address) external onlyRole(DEFAULT_ADMIN_ROLE) {
        bannedAccounts = IBannedAccounts(_address);
    }

    /**
     * @notice  Returns the configured banned accounts contract
     * @return  IBannedAccounts  Banned accounts contract
     */
    function getBannedAccounts() external view returns (IBannedAccounts) {
        return bannedAccounts;
    }

    /**
     * @notice  Processes the message coming from the bridge
     * @dev     WITHDRAW message is the only message that can be sent to portfolioMain.
     * Even when the contract is paused, this method is allowed for the messages that
     * are in flight to complete properly. Pause for upgrade, then wait to make sure no messages are in
     * flight then upgrade
     * @param   _xfer  Transfer message
     */
    function processXFerPayload(
        IPortfolio.XFER calldata _xfer
    ) external override nonReentrant onlyRole(PORTFOLIO_BRIDGE_ROLE) {
        if (_xfer.transaction == Tx.WITHDRAW) {
            address trader = UtilsLibrary.bytes32ToAddress(_xfer.trader);
            if (trader == address(0)) revert DexalotErrors.ZeroAddress();
            if (_xfer.quantity == 0) revert DexalotErrors.ZeroAmount();
            TokenDetails storage tokenDetails = tokenDetailsMap[_xfer.symbol];
            uint256 quantity = _scaleQuantity(_xfer.quantity, tokenDetails.l1Decimals, tokenDetails.decimals);

            quantity = _ensureLiquidity(_xfer.symbol, quantity);

            if (UtilsLibrary.isOptionSet(_xfer.customdata[0], uint8(Options.GASAIRDROP)) && quantity == 0) {
                revert PortfolioErrors.AirdropRequiresPositivePayout();
            }

            bool unwrapToken = _processOptions(_xfer, quantity);

            if (_xfer.symbol == native || unwrapToken) {
                //Withdraw native
                _sendNative(trader, quantity);
            } else {
                //Withdraw Token
                //We don't check the AuctionMode of the token in the mainnet. If Dexalot L1 allows the message to be sent
                //Then the token is no longer is auction
                tokenMap[_xfer.symbol].safeTransfer(trader, quantity);
            }
            _emitPortfolioEvent(trader, _xfer.symbol, quantity, 0, _xfer.transaction);
        } else {
            revert PortfolioErrors.UnsupportedTransactionType();
        }
    }

    /**
     * @notice  Processes custom withdrawal flags (such as unwrapping `wrappedNative` to native gas tokens)
     * @param   _xfer  Incoming withdrawal transfer payload
     * @param   quantity  Amount of `wrappedNative` to unwrap if `Options.UNWRAP` is set
     * @return  unwrapToken  True if `wrappedNative` was unwrapped into native gas tokens
     */
    function _processOptions(IPortfolio.XFER calldata _xfer, uint256 quantity) private returns (bool unwrapToken) {
        if (_xfer.customdata[0] == 0) {
            return false;
        }

        unwrapToken =
            UtilsLibrary.isOptionSet(_xfer.customdata[0], uint8(Options.UNWRAP)) &&
            _xfer.symbol == wrappedNative;

        if (unwrapToken) {
            IWrappedToken(address(tokenMap[wrappedNative])).withdraw(quantity);
        }
    }

    /**
     * @notice  Allows the owner to withdraw the fees collected from the bridge
     * @dev     Collect fees to pay for the bridge as native token
     * @dev     Only the owner can call this function
     * @param   _symbols  Array of symbols of tokens to withdraw
     */
    function collectBridgeFees(bytes32[] calldata _symbols) external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        for (uint256 i = 0; i < _symbols.length; ++i) {
            if (!tokenList.contains(_symbols[i])) revert DexalotErrors.TokenNotSupported();
            uint256 bcf = bridgeFeeCollected[_symbols[i]];
            if (bcf > 0) {
                bridgeFeeCollected[_symbols[i]] = 0;
                _symbols[i] == native
                    ? _sendNative(msg.sender, bcf)
                    : tokenMap[_symbols[i]].safeTransfer(msg.sender, bcf);
            }
        }
    }

    /**
     * @notice Set the wrapped native token symbol
     * @dev Only callable by admin
     * @param _wrappedNative Symbol of the wrapped native token
     */
    function setWrappedNative(bytes32 _wrappedNative) external onlyRole(DEFAULT_ADMIN_ROLE) {
        wrappedNative = _wrappedNative;
    }

    /**
     * @notice Sets or updates the YieldAdapter address
     * @dev Only callable by DEFAULT_ADMIN_ROLE. Before replacing an active adapter, admins should
     *      call `setYieldStakeBps(symbol, 0)` for all staked tokens to revoke ERC-20 allowances,
     *      harvest accrued interest via `harvestYield`, and withdraw principal via
     *      `withdrawPrincipalToPortfolio` (enforced by `hasStakedPrincipal()`).
     * @param _yieldAdapter Address of the YieldAdapter (or address(0) to disable)
     */
    function setYieldAdapter(address _yieldAdapter) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_yieldAdapter != address(0)) {
            if (IYieldAdapter(_yieldAdapter).portfolioMain() != address(this)) revert DexalotErrors.OnlyAdmin();
        }
        IYieldAdapter oldAdapter = yieldAdapter;
        if (address(oldAdapter) != address(0) && address(oldAdapter) != _yieldAdapter) {
            if (oldAdapter.hasStakedPrincipal()) revert DexalotErrors.NonZeroBalance();
        }
        emit AddressSet("PORTFOLIO", "P-SET-YIELDADAPTER", address(oldAdapter), _yieldAdapter);
        yieldAdapter = IYieldAdapter(_yieldAdapter);
    }

    /**
     * @notice Sets the target yield-staking allocation in basis points for a supported token
     * @dev Grants infinite approval (`type(uint256).max`) to `yieldAdapter` when `_yieldStakeBps > 0`
     *      for non-native tokens (used by `yieldAdapter.rebalanceYield`), or revokes approval to `0`
     *      when `_yieldStakeBps == 0`.
     * @param _symbol Token symbol
     * @param _yieldStakeBps Target allocation in basis points (`0`–`10000`)
     */
    function setYieldStakeBps(bytes32 _symbol, uint16 _yieldStakeBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_symbol == native && nativeDepositsRestricted) revert PortfolioErrors.NativeDepositsNotSupported();
        TokenDetails storage tokenDetails = tokenDetailsMap[_symbol];
        if (tokenDetails.symbol == bytes32(0) || _yieldStakeBps > 10000) {
            revert DexalotErrors.TokenNotSupported();
        }
        address adapterAddr = address(yieldAdapter);
        if (_symbol != native && adapterAddr != address(0)) {
            IERC20Upgradeable token = tokenMap[_symbol];
            uint256 currentAllowance = token.allowance(address(this), adapterAddr);
            if (_yieldStakeBps > 0 && currentAllowance == 0) {
                token.safeApprove(adapterAddr, type(uint256).max);
            } else if (_yieldStakeBps == 0 && currentAllowance > 0) {
                token.safeApprove(adapterAddr, 0);
            }
        }

        emit ParameterUpdated(_symbol, "P-SET-YIELDSTAKEBPS", tokenDetails.yieldStakeBps, _yieldStakeBps);
        tokenDetails.yieldStakeBps = _yieldStakeBps;
    }

    /**
     * @notice Allows `yieldAdapter` to pull idle native reserves during `rebalanceYield`
     * @dev Only callable by the configured `yieldAdapter`
     * @param _amount Amount of idle native funds to transfer to `yieldAdapter`
     */
    function pullNativeForYield(uint256 _amount) external override onlyYieldAdapter {
        _sendNative(msg.sender, _amount);
    }

    /**
     * @notice Receives harvested yield from `yieldAdapter` and credits it to `bridgeFeeCollected`
     * @dev Only callable by the configured `yieldAdapter`. Yield can later be withdrawn by admin
     *      via `collectBridgeFees`.
     * @param _symbol Symbol of the token (including native)
     * @param _amount Amount of yield credited
     */
    function creditYieldToBridgeFees(bytes32 _symbol, uint256 _amount) external payable override onlyYieldAdapter {
        _creditBridgeFees(_symbol, _amount);
    }

    /**
     * @notice Allows `DEFAULT_ADMIN_ROLE` to seed or top up `bridgeFeeCollected[_symbol]` directly
     * @dev Pre-funding a tiny reserve buffer (e.g., $1 of USDC or 0.001 native/WETH) on zero-fee
     *      markets or after `collectBridgeFees` guarantees `bridgeFeeCollected[_symbol] >= dust`
     *      so users always receive 100% of `_quantity` on terminal lending-pool exits.
     *      Topped-up funds remain owned by admin and withdrawable anytime via `collectBridgeFees`.
     * @param _symbol Symbol of the token (including native)
     * @param _amount Amount of tokens to add to `bridgeFeeCollected[_symbol]`
     */
    function fundBridgeFeeBuffer(
        bytes32 _symbol,
        uint256 _amount
    ) external payable override nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_symbol == native && nativeDepositsRestricted) revert PortfolioErrors.NativeDepositsNotSupported();
        _creditBridgeFees(_symbol, _amount);
    }

    /**
     * @dev Shared helper validating and crediting incoming native or ERC-20 funds to `bridgeFeeCollected[_symbol]`
     * @param _symbol Symbol of the token (including native)
     * @param _amount Amount to transfer in and credit to `bridgeFeeCollected[_symbol]`
     */
    function _creditBridgeFees(bytes32 _symbol, uint256 _amount) private {
        if (!tokenList.contains(_symbol) || _amount == 0) revert DexalotErrors.TokenNotSupported();

        if (_symbol == native) {
            if (msg.value != _amount) revert PortfolioErrors.InsufficientNativeBridgeFee();
        } else {
            if (msg.value != 0) revert PortfolioErrors.InsufficientNativeBridgeFee();
            tokenMap[_symbol].safeTransferFrom(msg.sender, address(this), _amount);
        }

        bridgeFeeCollected[_symbol] += _amount;
        emit BridgeFeesCredited(_symbol, msg.sender, _amount);
    }

    /**
     * @notice  Sends native gas tokens to `_to` using a low-level call
     * @param   _to  Recipient address
     * @param   _amount  Amount of native tokens to send
     */
    function _sendNative(address _to, uint256 _amount) private {
        UtilsLibrary.sendNative(_to, _amount);
    }

    function _onlyYieldAdapter() private view {
        if (msg.sender != address(yieldAdapter)) revert DexalotErrors.OnlyAdmin();
    }

    /**
     * @notice  Wrapper for emit event
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of token used in the transaction
     * @param   _feeCharged  Fee charged for the transaction
     * @param   transaction  Transaction type
     */
    function _emitPortfolioEvent(
        address _trader,
        bytes32 _symbol,
        uint256 _quantity,
        uint256 _feeCharged,
        Tx transaction
    ) private {
        emit PortfolioUpdated(transaction, _trader, _symbol, _quantity, _feeCharged, 0, 0, _trader);
    }

    /**
     * @notice  Scales a token quantity between `_fromDecimals` and `_toDecimals`
     * @param   _quantity  Amount to scale
     * @param   _fromDecimals  Source decimal precision
     * @param   _toDecimals  Target decimal precision
     * @return  uint256  Scaled token quantity
     */
    function _scaleQuantity(uint256 _quantity, uint8 _fromDecimals, uint8 _toDecimals) private pure returns (uint256) {
        if (_fromDecimals == _toDecimals) {
            return _quantity;
        }
        if (_fromDecimals > _toDecimals) {
            return _quantity / (10 ** (_fromDecimals - _toDecimals));
        }
        return _quantity * (10 ** (_toDecimals - _fromDecimals));
    }
}
