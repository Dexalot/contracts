// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.17;

import "./Portfolio.sol";
import "./interfaces/IPortfolioSub.sol";
import "./interfaces/IGasStation.sol";
import "./interfaces/IPortfolioMinter.sol";
import "./interfaces/IPortfolioBridgeSub.sol";
import "./interfaces/ITradePairs.sol";
import "./interfaces/IPortfolioSubHelper.sol";

/**
 * @title  Dexalot L1 (previously subnet) Portfolio
 * @notice Receives deposit messages from mainnets and sends withdraw requests back to any mainnet.
 *         Also transfers tokens between traders as their orders get matched.
 * @dev    Allows only the native token ("ALOT") to be withdrawn and deposited from/to the L1 wallet. Any other
 *         token deposit has to be done via PortfolioMain's deposit functions that send a message via the bridge.
 *         When the bridge's message receive event is emitted, PortfolioBridgeSub invokes `processXFerPayload`.
 *         All tokens including ALOT (native) can be withdrawn to mainnet using `withdrawToken`, which sends
 *         the funds back to the user's wallet on mainnet.
 *         TradePairs needs to have `EXECUTOR_ROLE` on PortfolioSub.
 *         ******* Gas Abstraction *******
 *         If a trader deposits an XX token and has 0 ALOT in their Dexalot L1 wallet (Gas Tank), this contract
 *         calls GasStation to deposit a small amount of ALOT to the user's Gas Tank for gas, deducting a tiny
 *         amount of the XX token transferred (`autoGas`). Setting `usedForGasSwap = false` disables autoGas
 *         for that token; ALOT can always be used. AutoGas also triggers during normal trading activity if
 *         the user's native balance falls below the threshold (see `_autoGas`).
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract PortfolioSub is Portfolio, IPortfolioSub {
    using EnumerableSetUpgradeable for EnumerableSetUpgradeable.Bytes32Set;

    // structure to track an asset
    struct AssetEntry {
        uint256 total;
        uint256 available;
    }

    // account address to assets map
    mapping(address => mapping(bytes32 => AssetEntry)) public assets;

    // bytes32 symbols to uint256(total) token map
    // Used for sanity checks comparing Dexalot L1 balances to Mainnet balances.
    // Incremented only with Tx.DEPOSIT; decremented only with Tx.WITHDRAW.
    // It assumes all funds originate from the mainnet without any exceptions. As a result, amounts
    // transferred from/to wallet in the Dexalot L1 are ignored (add/remove gas)
    // as well as autoGas and account to account Dexalot L1 transfers and Executions(token swaps)
    // 100 ALOT transferred from the mainnet
    // 100 ALOT is logged in tokenTotals. Any autoGas that this may trigger(0.1) or any add/remove gas
    // using some of this ALOT(10 AddGas) or tx.IXFERSENT (toAddress: 20) does not change the fact that Dexalot L1 has
    // 69.99(PortfolioSub) + 0.01(wallet) + 10(again same wallet) + 20(toAddress) = 100 ALOT in total.
    // tokenTotals does not keep track of ALOT being burned as gas. It assumes they are readily available in the
    // users wallet to be redoposited back to PortfolioSub.
    // GasStation & PortfolioBridgeSub should always be funded with ALOT that is sent from the mainnet.

    mapping(bytes32 => uint256) public tokenTotals;

    IGasStation private gasStation;
    IPortfolioMinter private portfolioMinter;
    // account for collecting autoGas transactions and also bridge fees
    address private treasury;
    // account collecting trading fees
    address public feeAddress;
    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");
    // role for trusted contracts to transfer tokens on behalf of users (e.g., OmniVaultManager)
    bytes32 public constant TRUSTED_TRANSFER_ROLE = keccak256("TRUSTED_TRANSFER_ROLE");
    // role allowing an address to move a token that is in auction between L1 accounts
    bytes32 public constant AUCTION_TRANSFER_ROLE = keccak256("AUCTION_TRANSFER_ROLE");

    // keep track of deposited and burned native tokens
    uint256 public totalNativeBurned;

    // version
    bytes32 public constant VERSION = bytes32("3.0.0");

    IPortfolioSubHelper private portfolioSubHelper;

    /**
     * @notice  Initializer for upgradeable PortfolioSub
     * @param   _native  Native token symbol of the chain
     * @param   _chainId  Chain ID of the chain
     */
    function initialize(bytes32 _native, uint32 _chainId) public override initializer {
        Portfolio.initialize(_native, _chainId);
        // Always add native with 0 Bridge Fee and 1 gasSwapRatio (1 ALOT for 1 ALOT)
        TokenDetails memory details = TokenDetails(
            18,
            address(0),
            ITradePairs.AuctionMode.OFF,
            _chainId,
            18,
            native,
            bytes32(0),
            native,
            false,
            0
        );
        _addToken(details, 0, 1e18);
    }

    /**
     * @notice  Adds the given token to the portfolio
     * @dev     Only callable by admin. Native symbol is added by default during initialization.
     * @param   _srcChainSymbol  Source chain symbol of the token
     * @param   _tokenAddress  Address of the token on the source chain
     * @param   _srcChainId  Source chain ID
     * @param   _decimals  Decimals of the token on the source chain
     * @param   _l1Decimals  Decimals of the token on Dexalot L1 (subnet)
     * @param   _mode  Starting auction mode of the token
     * @param   _fee  Bridge fee
     * @param   _gasSwapRatio  Amount of token to swap per ALOT
     * @param   _subnetSymbol  Dexalot L1 (subnet) symbol of the token
     */
    function addToken(
        bytes32 _srcChainSymbol,
        address _tokenAddress,
        uint32 _srcChainId,
        uint8 _decimals,
        uint8 _l1Decimals,
        ITradePairs.AuctionMode _mode,
        uint256 _fee,
        uint256 _gasSwapRatio,
        bytes32 _subnetSymbol
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        // Can't add Native Token because it has already been added in the Portfolio initialization
        if (_subnetSymbol != native) {
            TokenDetails memory details = TokenDetails(
                _decimals,
                _tokenAddress,
                _mode,
                _srcChainId,
                _l1Decimals,
                _subnetSymbol, //symbol
                bytes32(0), //symbolId
                _srcChainSymbol,
                true, // All tokens in Dexalot L1 (subnet) are virtual except native ALOT
                0
            );

            _addToken(details, _fee, _gasSwapRatio);
        }
    }

    /**
     * @notice  Adds the given token to PortfolioSub with address(0) on Dexalot L1 (subnet)
     * @dev     Overwrites tokenAddress with address(0) and uses local chainId on L1, while forwarding
     *          the actual source chain address and srcChainId to PortfolioBridgeSub.
     * @param   _details  Token details
     * @param   _fee  Bridge fee
     * @param   _gasSwapRatio  Amount of token to swap per ALOT
     */
    function _addToken(TokenDetails memory _details, uint256 _fee, uint256 _gasSwapRatio) internal override {
        address mainnetAddress = _details.tokenAddress;
        uint32 srcChainId = _details.srcChainId;
        uint8 mainnetDecimals = _details.decimals;
        _details.decimals = _details.l1Decimals; // Set Dexalot L1 (subnet) decimals
        if (!tokenList.contains(_details.symbol)) {
            // All tokens from mainnet have 0 address including AVAX because Dexalot L1(subnet) doesn't have ERC20
            _details.tokenAddress = address(0);
            // Dexalot L1(subnet) symbols are all virtual but need to be added with the subnet chainId
            _details.srcChainId = chainId;
            super._addToken(_details, _fee, _gasSwapRatio);
            // Tokens are added with default usedForGasSwap=false. They need to be set to true if/when necessary
            // except ALOT. It can always be used for this purpose
            bool isAlot = _details.symbol == bytes32("ALOT");
            _setBridgeParam(_details.symbol, _fee, isAlot ? _gasSwapRatio : 0, isAlot);
            tokenTotals[_details.symbol] = 0;
        }
        // Don't add native here as PortfolioBridgeSub may not be initialized yet
        // Native added when portfolioBridgeSub.SetPortfolio
        if (_details.symbol != native && address(portfolioBridge) != address(0)) {
            //Adding to PortfolioBridgeSub with the proper mainnet address and srcChainId
            IPortfolioBridgeSub(address(portfolioBridge)).addToken(
                _details.sourceChainSymbol,
                mainnetAddress,
                srcChainId,
                mainnetDecimals,
                _details.decimals,
                _details.auctionMode,
                _details.symbol,
                _fee
            );
        }
    }

    /**
     * @notice  Sets the bridge provider fee & gasSwapRatio per ALOT for the given token and usedForGasSwap flag
     * @dev     Requires `gasSwapRatio == 0` when `_usedForGasSwap` is false, and `gasSwapRatio > 0` when true.
     * @param   _symbol  Symbol of the token
     * @param   _fee  Fee to be set
     * @param   _gasSwapRatio  Amount of token to swap per ALOT
     * @param   _usedForGasSwap  Whether the token can be used for gas swaps
     */
    function _setBridgeParam(
        bytes32 _symbol,
        uint256 _fee,
        uint256 _gasSwapRatio,
        bool _usedForGasSwap
    ) internal override {
        if (!((!_usedForGasSwap && _gasSwapRatio == 0) || (_gasSwapRatio > 0 && _usedForGasSwap))) {
            revert PortfolioErrors.InvalidGasSwapRatio();
        }
        super._setBridgeParam(_symbol, _fee, _gasSwapRatio, _usedForGasSwap);
    }

    /**
     * @notice  Sets the account where trading commissions are collected
     * @dev     Only callable by admin
     * @param   _feeAddress  Address to collect trading fees
     */
    function setFeeAddress(address _feeAddress) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setAddress("SET_FEEADDRESS", feeAddress, _feeAddress);
        feeAddress = _feeAddress;
    }

    /**
     * @notice  Sets auction mode for a token
     * @dev     Only callable by DEFAULT_ADMIN_ROLE or EXECUTOR_ROLE (TradePairs)
     * @param   _symbol  Symbol of the token
     * @param   _mode  New auction mode
     */
    function setAuctionMode(bytes32 _symbol, ITradePairs.AuctionMode _mode) external {
        if (!hasRole(EXECUTOR_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedCaller();
        }
        uint256 oldValue = uint256(tokenDetailsMap[_symbol].auctionMode);
        tokenDetailsMap[_symbol].auctionMode = _mode;
        emit ParameterUpdated(_symbol, "P-AUCTION", oldValue, uint256(_mode));
    }

    /**
     * @notice  Frontend function to show a trader's total and available balance for a token
     * @param   _owner  Address of the trader
     * @param   _symbol  Symbol of the token
     * @return  total  Total balance of the trader
     * @return  available  Available balance of the trader
     * @return  assetType  Type of the token (NONE, NATIVE, or ERC20)
     */
    function getBalance(
        address _owner,
        bytes32 _symbol
    ) external view override returns (uint256 total, uint256 available, AssetType assetType) {
        assetType = AssetType.NONE;
        if (native == _symbol) {
            assetType = AssetType.NATIVE;
        } else if (tokenList.contains(_symbol)) {
            assetType = AssetType.ERC20;
        }
        AssetEntry storage asset = assets[_owner][_symbol];
        return (asset.total, asset.available, assetType);
    }

    /**
     * @notice  Function for TradePairs to transfer tokens between addresses as a result of an execution
     * @dev     Calculates maker and taker fees via `calculateFeeAmounts` and settles both sides of the trade.
     * @param   _execution  Execution struct
     * @return  makerFee  Maker fee
     * @return  takerFee  Taker fee
     */
    function addExecution(
        ITradePairs.Execution calldata _execution
    ) external override onlyRole(EXECUTOR_ROLE) returns (uint256 makerFee, uint256 takerFee) {
        address takerFeeCollector;
        uint256 takerFeeCollectorAmount;
        (makerFee, takerFee, takerFeeCollector, takerFeeCollectorAmount) = _calculateFeeAmounts(_execution);
        if (_execution.makerSide == ITradePairs.Side.BUY) {
            // decrease maker quote and increase taker quote
            _transferToken(
                _execution.makerAddr,
                _execution.takerAddr,
                _execution.quoteSymbol,
                _execution.quoteAmount,
                takerFee,
                Tx.EXECUTION,
                true,
                takerFeeCollector,
                takerFeeCollectorAmount
            );
            // increase maker base and decrease taker base
            _transferToken(
                _execution.takerAddr,
                _execution.makerAddr,
                _execution.baseSymbol,
                _execution.baseAmount,
                makerFee,
                Tx.EXECUTION,
                false,
                address(0),
                0
            );
        } else {
            // increase maker quote and decrease taker quote
            _transferToken(
                _execution.takerAddr,
                _execution.makerAddr,
                _execution.quoteSymbol,
                _execution.quoteAmount,
                makerFee,
                Tx.EXECUTION,
                false,
                address(0),
                0
            );
            // decrease maker base and increase taker base
            _transferToken(
                _execution.makerAddr,
                _execution.takerAddr,
                _execution.baseSymbol,
                _execution.baseAmount,
                takerFee,
                Tx.EXECUTION,
                true,
                takerFeeCollector,
                takerFeeCollectorAmount
            );
        }
    }

    /**
     * @notice  Calculates the maker and taker fees and the collector's cut of the taker fee
     * @dev     `collectorRate` is capped by `takerRate`, keeping `takerFeeCollectorAmount <= takerFee`.
     * @param   _execution  Execution struct
     * @return  makerFee  Fee charged to the maker
     * @return  takerFee  Fee charged to the taker
     * @return  takerFeeCollector  Maker earning part of the taker fee, or address(0)
     * @return  takerFeeCollectorAmount  Portion of takerFee that goes to takerFeeCollector
     */
    function _calculateFeeAmounts(
        ITradePairs.Execution calldata _execution
    )
        private
        view
        returns (uint256 makerFee, uint256 takerFee, address takerFeeCollector, uint256 takerFeeCollectorAmount)
    {
        uint256 makerRate;
        uint256 takerRate;
        uint32 collectorRate;

        (makerRate, takerRate, takerFeeCollector, collectorRate) = portfolioSubHelper.getRates(
            _execution.makerAddr,
            _execution.takerAddr,
            _execution.tradePairId,
            uint256(_execution.makerRate),
            uint256(_execution.takerRate)
        );

        bool makerBuy = _execution.makerSide == ITradePairs.Side.BUY;
        uint256 takerNotional = makerBuy ? _execution.quoteAmount : _execution.baseAmount;
        uint256 makerNotional = makerBuy ? _execution.baseAmount : _execution.quoteAmount;

        makerFee = UtilsLibrary.getFee(makerNotional, makerRate);
        takerFee = UtilsLibrary.getFee(takerNotional, takerRate);
        if (collectorRate > 0 && takerFee > 0) {
            // Truncated share of notional (not getFee): 1-unit dust floor goes to feeAddress; never exceeds takerFee
            takerFeeCollectorAmount = UtilsLibrary.min((takerNotional * collectorRate) / TENK, takerFee);
        }
    }

    /**
     * @notice  Processes the message coming from the bridge
     * @dev     DEPOSIT message is the only message that can be sent to PortfolioSub.
     *          Allowed even while paused so in-flight bridge messages can complete cleanly.
     * @param   _xfer  Transfer message
     */
    function processXFerPayload(
        IPortfolio.XFER calldata _xfer
    ) external override nonReentrant onlyRole(PORTFOLIO_BRIDGE_ROLE) {
        // Should not avoid revert if symbol not found. This will block the bridge
        if (!tokenList.contains(_xfer.symbol)) revert DexalotErrors.TokenNotSupported();
        if (_xfer.quantity == 0) revert DexalotErrors.ZeroAmount();
        // Only allow deposits in the Dexalot L1(subnet) from PortfolioBridgeSub that has
        // PORTFOLIO_BRIDGE_ROLE and not from the users
        if (_xfer.transaction == Tx.DEPOSIT) {
            address trader = UtilsLibrary.bytes32ToAddress(_xfer.trader);
            // Deposit the entire amount to the portfolio first
            _safeIncrease(trader, _xfer.symbol, _xfer.quantity, 0, _xfer.transaction, trader, address(0), 0);
            // Use some of the newly deposited portfolio holding to fill up Gas Tank
            _autoGas(trader, _xfer.symbol, _xfer.transaction);
        } else {
            revert PortfolioErrors.UnsupportedTransactionType();
        }
    }

    /**
     * @notice  Deposits a small amount of gas token (ALOT) to trader's wallet in exchange for a portfolio token
     * @dev     Only callable by EXECUTOR_ROLE when unpaused
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol to be used in exchange for gas token
     */
    function autoGas(address _trader, bytes32 _symbol) external override whenNotPaused onlyRole(EXECUTOR_ROLE) {
        _autoGas(_trader, _symbol, Tx.AUTOFILL);
    }

    /**
     * @notice  Refills a trader's Dexalot L1 wallet (Gas Tank) with native ALOT when balance is low
     * @dev     Uses the trader's portfolio ALOT first if sufficient; otherwise swaps `_symbol` to treasury
     *          via GasStation, or grants a one-time airdrop on `Tx.DEPOSIT` if `_trader.balance == 0`.
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _transaction  Transaction type
     * @return  tankFull  True if the trader's Gas Tank is at or above threshold
     */
    function _autoGas(address _trader, bytes32 _symbol, Tx _transaction) private returns (bool tankFull) {
        uint256 gasAmount = gasStation.gasAmount();
        // Start refilling at 50%
        if (_trader.balance <= ((gasAmount * 5) / 10)) {
            // A contract never pays for its own gas, the account sending the transaction does, so it has
            // no gas tank to fill. Checked here so account is warm to save on gas.
            if (_trader.code.length > 0) {
                return false;
            }
            // User has enough ALOT in his portfolio, no need to swap ALOT with the token sent
            // Just withdraw ALOT from his portfolio to his wallet
            mapping(bytes32 => AssetEntry) storage traderAssets = assets[_trader];
            uint256 nativeAvail = traderAssets[native].available;
            if (gasAmount <= nativeAvail) {
                _withdrawNative(_trader, UtilsLibrary.min(nativeAvail, gasAmount * 10));
                // Withdraw from portfolio up to 10 * gasAmount = 1 ALOT.
                // ALOT is already available in the user's portfolio hence we withdraw his own ALOT up 10 times
                // the usual gasTank amount to give plenty of reserves
                tankFull = true;
            } else if (address(gasStation).balance >= gasAmount) {
                // if the swap rate is not set for the token or canUseForSwap is false then getSwapAmount returns 0
                // and no gas is deposited to the users wallet Unless it is a DEPOSIT transaction from the mainnet
                // amountToSwap : Amount of token to be deducted from trader's portfolio and transferred to treasury
                // in exchange for the replenishmentAmount(ALOT) deposited in trader's wallet
                uint256 amountToSwap = _getSwapAmount(_symbol, gasAmount);
                if (amountToSwap > 0) {
                    if (amountToSwap <= traderAssets[_symbol].available) {
                        try gasStation.requestGas(_trader, gasAmount) {
                            _transferToken(
                                _trader,
                                treasury,
                                _symbol,
                                amountToSwap,
                                0,
                                Tx.AUTOFILL,
                                false,
                                address(0),
                                0
                            );

                            tankFull = true;
                        } catch {}
                    }
                    // Always deposit some ALOT for any tokens coming from the mainnet, if the trader has 0 balance
                    // We don't want the user to go through the hassle of acquiring our Dexalot L1(subnet) gas token ALOT first in
                    // order to initiate a transaction. This is equivalent of an airdrop
                    // but can't be exploited because the gas fee paid by the user in terms of mainnet gas token
                    // for this DEPOSIT transaction (AVAX) is well above the airdrop. The user is charged for the layerzero/icm
                    // bridge fee on source chain which costs more $ than the airdrop
                } else if (_transaction == Tx.DEPOSIT && _trader.balance == 0) {
                    try gasStation.requestGas(_trader, gasAmount) {
                        tankFull = true;
                    } catch {}
                }
            }
        } else {
            tankFull = true;
        }
    }

    /**
     * @notice  Deposits native ALOT from the Dexalot L1 wallet to the portfolio (RemoveGas)
     * @param   _from  Address of the depositor
     */
    function depositNative(
        address payable _from,
        IPortfolioBridge.BridgeProvider
    ) external payable override whenNotPaused nonReentrant {
        if (_from != msg.sender && msg.sender != address(this)) revert DexalotErrors.UnauthorizedSender();
        if (!allowDeposit) revert PortfolioErrors.DepositsPaused();
        // We burn the deposit amount but still credit the user account because we minted the ALOT with withdrawNative
        // solhint-disable-next-line avoid-low-level-calls
        (bool sent, ) = address(0).call{value: msg.value}("");
        if (!sent) revert DexalotErrors.NativeTransferFailed();
        // the ending balance cannot be lower than the twice the gasAmount that we would deposit
        // using autoGas. Currently 0.1*2= 0.2 ALOT
        if (_from.balance < gasStation.gasAmount() * 2) revert PortfolioErrors.InsufficientGasTankBalance();
        totalNativeBurned += msg.value;
        _safeIncrease(_from, native, msg.value, 0, Tx.REMOVEGAS, _from, address(0), 0);
    }

    /**
     * @notice  Withdraws native ALOT from the portfolio into the Dexalot L1 wallet (AddGas)
     * @dev     Decreases user's ALOT balance and calls PortfolioMinter to mint native ALOT
     * @param   _to  Address of the withdrawer
     * @param   _quantity  Amount of native ALOT to withdraw
     */
    function withdrawNative(address payable _to, uint256 _quantity) external override whenNotPaused nonReentrant {
        if (_to != msg.sender) revert DexalotErrors.UnauthorizedSender();
        _withdrawNative(_to, _quantity);
    }

    /**
     * @notice  Internal helper that deducts native ALOT from portfolio and mints it to `_to`
     * @param   _to  Address of the withdrawer
     * @param   _quantity  Amount of native ALOT to withdraw
     */
    function _withdrawNative(address _to, uint256 _quantity) private {
        _safeDecrease(_to, native, _quantity, 0, Tx.ADDGAS, _to);
        portfolioMinter.mint(_to, _quantity);
    }

    /**
     * @notice  Withdraws token to an EVM destination chain
     * @param   _to  Address of the withdrawer
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of the token
     * @param   _bridge  Bridge provider enum
     * @param   _dstChainListOrgChainId  Destination chain ID
     */
    function withdrawToken(
        address _to,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId
    ) external override whenNotPaused nonReentrant {
        if (_to != msg.sender) revert DexalotErrors.UnauthorizedSender();
        _withdrawToken(
            _to,
            UtilsLibrary.addressToBytes32(_to),
            _symbol,
            _quantity,
            _bridge,
            _dstChainListOrgChainId,
            bytes1(0)
        );
    }

    /**
     * @notice  Withdraws token to any destination chain including options
     * @param   _from  Source address of the withdrawer
     * @param   _to  Bytes32 destination address of the withdrawer
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of the token
     * @param   _bridge  Bridge provider enum
     * @param   _dstChainListOrgChainId  Destination chain ID
     * @param   _options  Options for the withdrawal transaction
     */
    function withdrawToken(
        address _from,
        bytes32 _to,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes1 _options
    ) external override whenNotPaused nonReentrant {
        if (_from != msg.sender) revert DexalotErrors.UnauthorizedSender();
        _withdrawToken(_from, _to, _symbol, _quantity, _bridge, _dstChainListOrgChainId, _options);
    }

    /**
     * @notice  Internal withdrawal implementation validating token state, deducting balance/fees, and bridging
     */
    function _withdrawToken(
        address _from,
        bytes32 _to,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes1 _options
    ) private {
        TokenDetails storage tokenDetails = tokenDetailsMap[_symbol];
        if (tokenDetails.symbol == bytes32(0)) revert DexalotErrors.TokenNotSupported();
        if (tokenDetails.auctionMode != ITradePairs.AuctionMode.OFF) revert PortfolioErrors.AuctionNotFinalized();

        // bridgeFee = bridge Fees both in the Mainnet the Dexalot L1(subnet)
        // no bridgeFees for treasury and feeCollector (isAdminAccountForRates)
        // bridgeParams[_symbol].fee is redundant in the Dexalot L1(subnet) and has been replaced
        // with portfolioBridge.getBridgeFee which uses
        // portfolioBridgeSub.tokenInfoMapBySymbolChainId mapping as of Apr 1, 2024 CD
        uint256 bridgeFee = portfolioSubHelper.isAdminAccountForRates(_from)
            ? 0
            : getBridgeFee(_bridge, _dstChainListOrgChainId, _symbol, _quantity, _from, _options);

        // Truncate the quantity such that quantity - bridgeFee is accurate to destination chain decimals
        _quantity = IPortfolioBridgeSub(address(portfolioBridge)).truncateQuantity(
            _dstChainListOrgChainId,
            _symbol,
            _quantity,
            bridgeFee
        );

        _safeDecrease(_from, _symbol, _quantity, bridgeFee, Tx.WITHDRAW, _from);
        portfolioBridge.sendXChainMessage(
            _dstChainListOrgChainId,
            _bridge,
            XFER(0, Tx.WITHDRAW, _to, _symbol, _quantity - bridgeFee, block.timestamp, _options),
            _from
        );
    }

    /**
     * @notice  Increases the balance of the user
     * @dev     `_feeCharged` is deducted from `_amount` before crediting the user and transferred to fee accounts.
     *          Increments `tokenTotals[_symbol]` on `Tx.DEPOSIT`.
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _amount  Amount of the token
     * @param   _feeCharged  Fee charged for the transaction
     * @param   _transaction  Transaction type
     * @param   _traderOther  Counterparty address involved in the transaction
     * @param   _feeAddress  Address to receive a share of `_feeCharged`, or address(0)
     * @param   _feeAddressAmount  Portion of `_feeCharged` for `_feeAddress`
     */
    function _safeIncrease(
        address _trader,
        bytes32 _symbol,
        uint256 _amount,
        uint256 _feeCharged,
        Tx _transaction,
        address _traderOther,
        address _feeAddress,
        uint256 _feeAddressAmount
    ) private {
        if (_amount == 0 || _amount < _feeCharged) revert PortfolioErrors.InsufficientFeeCoverage();
        uint256 quantityLessFee = _amount - _feeCharged;
        AssetEntry storage asset = assets[_trader][_symbol];
        asset.total += quantityLessFee;
        asset.available += quantityLessFee;
        //Commissions are always taken from incoming currency. This takes care of ALL EXECUTION and DEPOSIT and INTXFER
        if (_feeAddress == address(0) || _feeAddressAmount == 0) {
            _safeTransferFee(feeAddress, _symbol, _feeCharged);
        } else {
            // safeTransferFee is a no-op at 0, so a collector taking the whole fee needs no special case
            _safeTransferFee(_feeAddress, _symbol, _feeAddressAmount);
            _safeTransferFee(feeAddress, _symbol, _feeCharged - _feeAddressAmount);
        }
        if (_transaction == Tx.DEPOSIT) {
            tokenTotals[_symbol] += _amount;
        }
        _emitPortfolioEvent(_trader, _symbol, _amount, _feeCharged, _transaction, _traderOther);
    }

    /**
     * @notice  Decreases the total balance of the user
     * @dev     `_feeCharged` is credited to `treasury` (bridge fee) and deducted from `tokenTotals` on `Tx.WITHDRAW`.
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _amount  Amount of the token
     * @param   _feeCharged  Fee charged for the transaction
     * @param   _transaction  Transaction type
     * @param   _traderOther  Counterparty address involved in the transaction
     */
    function _safeDecreaseTotal(
        address _trader,
        bytes32 _symbol,
        uint256 _amount,
        uint256 _feeCharged,
        Tx _transaction,
        address _traderOther
    ) private {
        AssetEntry storage asset = assets[_trader][_symbol];
        if (_amount == 0 || _amount <= _feeCharged) revert PortfolioErrors.WithdrawBelowMinimum();
        // Using assert here because safeDecreaseTotal is only called directly(without calling SafeDecrease) when
        // a maker order is filled. its available amount had already been reserved(decreased). When filled, we only
        // need to decrease the total by the same amount. Hence this scenario is not possible.
        assert(_amount <= asset.total);
        // decrease the total quantity from the user balances.
        unchecked {
            asset.total -= _amount;
        }
        // This is bridge fee going to treasury. Commissions go to feeAddress
        _safeTransferFee(treasury, _symbol, _feeCharged);
        if (_transaction == Tx.WITHDRAW) {
            uint256 tot = tokenTotals[_symbol];
            // Using assert here because the sum of all the holdings of the addresses in the L1
            // should equal to tokenTotals for the symbol at all times, no exceptions.
            assert(_amount <= tot);
            // _feeCharged is still left in the Dexalot L1(subnet)
            unchecked {
                tokenTotals[_symbol] = tot - (_amount - _feeCharged);
            }
        }
        _emitPortfolioEvent(_trader, _symbol, _amount, _feeCharged, _transaction, _traderOther);
    }

    /**
     * @notice  Decreases both available and total balance of the user
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _amount  Amount of the token
     * @param   _feeCharged  Fee charged for the transaction
     * @param   _transaction  Transaction type
     * @param   _traderOther  Counterparty address involved in the transaction
     */
    function _safeDecrease(
        address _trader,
        bytes32 _symbol,
        uint256 _amount,
        uint256 _feeCharged,
        Tx _transaction,
        address _traderOther
    ) private {
        AssetEntry storage asset = assets[_trader][_symbol];
        if (_amount > asset.available) revert PortfolioErrors.InsufficientAvailableBalance();
        unchecked {
            asset.available -= _amount;
        }
        _safeDecreaseTotal(_trader, _symbol, _amount, _feeCharged, _transaction, _traderOther);
    }

    /**
     * @notice  Function for TradePairs to adjust available balance as a result of an order update
     * @param   _transaction  Transaction type (`INCREASEAVAIL` or `DECREASEAVAIL`)
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _amount  Amount of the token
     */
    function adjustAvailable(
        Tx _transaction,
        address _trader,
        bytes32 _symbol,
        uint256 _amount
    ) external override onlyRole(EXECUTOR_ROLE) {
        AssetEntry storage asset = assets[_trader][_symbol];
        if (_transaction == Tx.INCREASEAVAIL) {
            asset.available += _amount;
        } else if (_transaction == Tx.DECREASEAVAIL) {
            //using assert here because it should not happen as checkAvailable ensures the funding at the time of order entry
            assert(_amount <= asset.available);
            unchecked {
                asset.available -= _amount;
            }
        } else {
            revert PortfolioErrors.UnsupportedTransactionType();
        }

        _emitPortfolioEvent(_trader, _symbol, _amount, 0, _transaction, _trader);
    }

    /**
     * @notice  Checks whether `_trader` has at least `_amount` available for `_symbol`
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _amount  Amount of the token
     * @return  code  Empty bytes32 if sufficient, or `"P-AFNE-01"` if insufficient
     */
    function checkAvailable(
        address _trader,
        bytes32 _symbol,
        uint256 _amount
    ) external view override returns (bytes32 code) {
        if (_amount > assets[_trader][_symbol].available) {
            code = "P-AFNE-01";
        }
    }

    /**
     * @notice  Internal balance transfer between two portfolio accounts
     * @param   _from  Address of the sender
     * @param   _to  Address of the receiver
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of the token
     * @param   _feeCharged  Fee charged for the transaction
     * @param   _transaction  Transaction type
     * @param   _decreaseTotalOnly  If true, only total balance is decreased
     * @param   _feeAddress  Address to receive a share of the fee, if feeCharged > 0
     * @param   _feeAddressAmount  Portion of the fee `_feeAddress` receives
     */
    function _transferToken(
        address _from,
        address _to,
        bytes32 _symbol,
        uint256 _quantity,
        uint256 _feeCharged,
        Tx _transaction,
        bool _decreaseTotalOnly,
        address _feeAddress,
        uint256 _feeAddressAmount
    ) private {
        _decreaseTotalOnly
            ? _safeDecreaseTotal(_from, _symbol, _quantity, 0, _transaction, _to)
            : _safeDecrease(_from, _symbol, _quantity, 0, _transaction, _to);

        _safeIncrease(
            _to,
            _symbol,
            _quantity,
            _feeCharged,
            _transaction == Tx.IXFERSENT ? Tx.IXFERREC : _transaction,
            _from,
            _feeAddress,
            _feeAddressAmount
        );
    }

    /**
     * @notice  Transfers token from `msg.sender`'s portfolio to `_to`'s portfolio
     * @dev     Internal portfolio balance transfer (not an ERC20 transfer)
     * @param   _to  Address of the receiver
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of the token
     */
    function transferToken(
        address _to,
        bytes32 _symbol,
        uint256 _quantity
    ) external override whenNotPaused nonReentrant {
        _transferTokenSingle(msg.sender, _to, _symbol, _quantity);
        _autoGas(_to, _symbol, Tx.AUTOFILL);
    }

    /**
     * @notice  Validates and executes a single internal portfolio transfer from `_from` to `_to`
     */
    function _transferTokenSingle(address _from, address _to, bytes32 _symbol, uint256 _quantity) private {
        if (_to == msg.sender) revert PortfolioErrors.SameOriginAndDestination();
        if (!tokenList.contains(_symbol)) revert DexalotErrors.TokenNotSupported();
        if (!_auctionTransferAllowed(_symbol, msg.sender)) revert PortfolioErrors.AuctionNotFinalized();
        _transferToken(_from, _to, _symbol, _quantity, 0, Tx.IXFERSENT, false, address(0), 0);
    }

    /**
     * @notice  Bulk transfers tokens from `_from`'s portfolio to `_to`'s portfolio
     * @dev     `_from` must be `msg.sender` or `msg.sender` must hold `TRUSTED_TRANSFER_ROLE`
     * @param   _from  Address of the sender
     * @param   _to  Address of the receiver
     * @param   _symbols  Array of token symbols
     * @param   _quantities  Array of token amounts
     */
    function bulkTransferTokens(
        address _from,
        address _to,
        bytes32[] calldata _symbols,
        uint256[] calldata _quantities
    ) external whenNotPaused nonReentrant {
        if (_from != msg.sender && !hasRole(TRUSTED_TRANSFER_ROLE, msg.sender)) {
            revert DexalotErrors.UnauthorizedSender();
        }
        uint256 symLen = _symbols.length;
        if (symLen != _quantities.length || symLen == 0) revert DexalotErrors.ArrayLengthMismatch();
        for (uint256 i = 0; i < symLen; ) {
            _transferTokenSingle(_from, _to, _symbols[i], _quantities[i]);
            unchecked {
                ++i;
            }
        }
        _autoGas(_to, _symbols[0], Tx.AUTOFILL);
    }

    /**
     * @notice  Whether `_sender` may transfer `_symbol` between L1 accounts
     * @dev     Auction tokens are frozen for account-to-account transfers except for `AUCTION_TRANSFER_ROLE`.
     * @param   _symbol  Symbol of the token
     * @param   _sender  Address initiating the transfer
     * @return  bool  True if the transfer is allowed
     */
    function _auctionTransferAllowed(bytes32 _symbol, address _sender) private view returns (bool) {
        return
            tokenDetailsMap[_symbol].auctionMode == ITradePairs.AuctionMode.OFF ||
            hasRole(AUCTION_TRANSFER_ROLE, _sender);
    }

    /**
     * @notice  Credits collected fees to a fee or treasury portfolio account
     * @param   _to  Fee or treasury address
     * @param   _symbol  Symbol of the token
     * @param   _feeCharged  Fee amount to credit
     */
    function _safeTransferFee(address _to, bytes32 _symbol, uint256 _feeCharged) private {
        if (_feeCharged > 0) {
            AssetEntry storage asset = assets[_to][_symbol];
            asset.total += _feeCharged;
            asset.available += _feeCharged;
        }
    }

    /**
     * @notice  Returns a trader's balances for registered tokens (optionally paginated by 50)
     * @dev     Pass `_pageNo == 0` to scan all tokens in a single call. Non-zero balances are packed
     *          at the front of the returned arrays; trailing entries have `symbols[i] == bytes32(0)`.
     * @param   _owner  Address of the trader
     * @param   _pageNo  1-based page number (50 tokens per page), or 0 for all tokens
     * @return  symbols  Array of token symbols
     * @return  total  Array of total balances
     * @return  available  Array of available balances
     */
    function getBalances(
        address _owner,
        uint256 _pageNo
    ) external view returns (bytes32[] memory symbols, uint256[] memory total, uint256[] memory available) {
        uint256 nbrOfTokens = tokenList.length();
        uint256 pageSize = 50;
        if (_pageNo == 0) {
            _pageNo = 1;
        } else {
            uint256 maxPageNo = (nbrOfTokens + pageSize - 1) / pageSize;
            _pageNo = UtilsLibrary.min(_pageNo, maxPageNo);
            nbrOfTokens = _pageNo == maxPageNo && nbrOfTokens % pageSize != 0 ? nbrOfTokens % pageSize : pageSize;
        }

        symbols = new bytes32[](nbrOfTokens);
        total = new uint256[](nbrOfTokens);
        available = new uint256[](nbrOfTokens);

        uint256 i;
        uint256 tokenLocation = (_pageNo - 1) * pageSize;
        while (nbrOfTokens > 0) {
            bytes32 symbol = tokenList.at(nbrOfTokens + tokenLocation - 1);
            AssetEntry storage asset = assets[_owner][symbol];
            if (asset.total > 0) {
                symbols[i] = symbol;
                total[i] = asset.total;
                available[i] = asset.available;
                unchecked {
                    ++i;
                }
            }
            unchecked {
                --nbrOfTokens;
            }
        }
    }

    /**
     * @notice  Returns the amount of token to deduct from user's holding for a given gas amount (in ALOT terms)
     * @param   _symbol  Symbol of the token
     * @param   _gasAmount  Amount of gas to be swapped (in ALOT terms)
     * @return  uint256  Amount of the token to be swapped
     */
    function _getSwapAmount(bytes32 _symbol, uint256 _gasAmount) private view returns (uint256) {
        BridgeParams storage bridgeParam = bridgeParams[_symbol];
        return bridgeParam.usedForGasSwap ? (bridgeParam.gasSwapRatio * _gasAmount) / 1e18 : 0;
    }

    /**
     * @notice  Sets the PortfolioSubHelper (rebate/rate) contract
     * @dev     Only callable by admin
     * @param   _portfolioSubHelper  PortfolioSubHelper contract address
     */
    function setPortfolioSubHelper(IPortfolioSubHelper _portfolioSubHelper) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setAddress("SET_SUBNETHELPER", address(portfolioSubHelper), address(_portfolioSubHelper));
        portfolioSubHelper = _portfolioSubHelper;
    }

    /**
     * @notice  Returns the PortfolioSubHelper contract
     * @return  IPortfolioSubHelper  PortfolioSubHelper contract
     */
    function getPortfolioSubHelper() external view returns (IPortfolioSubHelper) {
        return portfolioSubHelper;
    }

    /**
     * @notice  Returns the GasStation contract
     * @return  IGasStation  GasStation contract
     */
    function getGasStation() external view returns (IGasStation) {
        return gasStation;
    }

    /**
     * @notice  Sets the GasStation contract
     * @dev     Only callable by admin
     * @param   _gasStation  GasStation contract address
     */
    function setGasStation(IGasStation _gasStation) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setAddress("SET_GASSTATION", address(gasStation), address(_gasStation));
        gasStation = _gasStation;
    }

    /**
     * @notice  Returns the treasury wallet address
     * @return  address  Address of the treasury wallet
     */
    function getTreasury() external view returns (address) {
        return treasury;
    }

    /**
     * @notice  Sets the treasury wallet where tokens are collected for autoGas ALOT replenishments
     * @dev     Only callable by admin
     * @param   _treasury  Address of the treasury wallet
     */
    function setTreasury(address _treasury) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setAddress("SET_TREASURY", treasury, _treasury);
        treasury = _treasury;
    }

    /**
     * @notice  Returns the PortfolioMinter contract
     * @return  IPortfolioMinter  PortfolioMinter contract
     */
    function getPortfolioMinter() external view returns (IPortfolioMinter) {
        return portfolioMinter;
    }

    /**
     * @notice  Sets the PortfolioMinter contract
     * @dev     Only callable by admin
     * @param   _portfolioMinter  PortfolioMinter contract address
     */
    function setPortfolioMinter(IPortfolioMinter _portfolioMinter) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setAddress("SET_PORTFOLIOMINTER", address(portfolioMinter), address(_portfolioMinter));
        portfolioMinter = _portfolioMinter;
    }

    /**
     * @notice  Shared helper to validate a non-zero address and emit `AddressSet`
     */
    function _setAddress(string memory _action, address _oldAddr, address _newAddr) private {
        UtilsLibrary.checkNonZero(_newAddr);
        emit AddressSet("PORTFOLIO", _action, _oldAddr, _newAddr);
    }

    /**
     * @notice  Wrapper for emitting `PortfolioUpdated` with cached post-operation balances
     * @param   _trader  Address of the trader
     * @param   _symbol  Symbol of the token
     * @param   _quantity  Amount of token used in the transaction
     * @param   _feeCharged  Fee charged for the transaction
     * @param   _transaction  Transaction type
     * @param   _traderOther  Counterparty address involved in the transaction
     */
    function _emitPortfolioEvent(
        address _trader,
        bytes32 _symbol,
        uint256 _quantity,
        uint256 _feeCharged,
        Tx _transaction,
        address _traderOther
    ) private {
        AssetEntry storage asset = assets[_trader][_symbol];
        emit PortfolioUpdated(
            _transaction,
            _trader,
            _symbol,
            _quantity,
            _feeCharged,
            asset.total,
            asset.available,
            _traderOther
        );
    }

    /**
     * @notice  Removes a token from PortfolioBridgeSub and, if no other source chain shares `_subnetSymbol`,
     *          removes it from PortfolioSub
     * @dev     `tokenTotals[_subnetSymbol]` must be 0 before removal. Always pass the source chain ID
     *          of the token being removed (not the Dexalot L1 chain ID).
     * @param   _srcChainSymbol  Source chain symbol of the token
     * @param   _srcChainId  Source chain ID of the token to be removed
     * @param   _subnetSymbol  Dexalot L1 (subnet) symbol of the token
     */
    function removeToken(
        bytes32 _srcChainSymbol,
        uint32 _srcChainId,
        bytes32 _subnetSymbol
    ) public override onlyRole(DEFAULT_ADMIN_ROLE) whenPaused {
        if (tokenTotals[_subnetSymbol] != 0) revert DexalotErrors.NonZeroBalance();
        if (_subnetSymbol == native && _srcChainId == chainId) revert DexalotErrors.NonZeroBalance();

        IPortfolioBridgeSub bridge = IPortfolioBridgeSub(address(portfolioBridge));
        if (!bridge.removeToken(_srcChainSymbol, _srcChainId, _subnetSymbol)) {
            return;
        }

        bytes32[] memory tokenListById = portfolioBridge.getTokenList();
        uint256 len = tokenListById.length;
        for (uint256 i = 0; i < len; ) {
            if (bridge.getTokenDetails(tokenListById[i]).symbol == _subnetSymbol) {
                return;
            }
            unchecked {
                ++i;
            }
        }
        //PortfolioBridgeSub checks if it exists. No need to check again before deleting
        delete tokenTotals[_subnetSymbol];

        _removeToken(_subnetSymbol, _srcChainId);
    }
}
