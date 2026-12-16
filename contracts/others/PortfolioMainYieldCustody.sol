// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.17;

import "@openzeppelin/contracts-upgradeable/token/ERC20/utils/SafeERC20Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/IERC20MetadataUpgradeable.sol";

import "../Portfolio.sol";
import "../interfaces/ITradePairs.sol";
import "../interfaces/IPortfolioMain.sol";
import "../interfaces/IWrappedToken.sol";
import "../interfaces/IYieldAdapter.sol";

/**
 * @title PortfolioMainYieldCustody
 * @notice Minimal PortfolioMain implementation inheriting from `Portfolio` for testing yield adapters
 *         in production with `DEFAULT_ADMIN_ROLE` custody only and zero `PortfolioBridge` interactions.
 */
contract PortfolioMainYieldCustody is Portfolio, IPortfolioMain {
    using EnumerableSetUpgradeable for EnumerableSetUpgradeable.Bytes32Set;
    using SafeERC20Upgradeable for IERC20Upgradeable;

    bytes32 public constant VERSION = bytes32("3.0.0");

    mapping(bytes32 => IERC20Upgradeable) public override tokenMap;
    mapping(bytes32 => uint256) public override bridgeFeeCollected;

    bool public override nativeDepositsRestricted;
    bytes32 public wrappedNative;

    IYieldAdapter public override yieldAdapter;

    modifier onlyYieldAdapter() {
        if (msg.sender != address(yieldAdapter)) revert DexalotErrors.OnlyAdmin();
        _;
    }

    function initialize(bytes32 _native, uint32 _chainId) public override initializer {
        Portfolio.initialize(_native, _chainId);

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
        _addToken(details, 0, 1e16);
    }

    /**
     * @dev Accepts native transfers back from `wrappedNative` or `yieldAdapter` without reverting.
     *      Direct native transfers from `DEFAULT_ADMIN_ROLE` are accepted into custody; all others revert.
     */
    function _handleReceive() internal override {
        if (wrappedNative != bytes32(0) && msg.sender == address(tokenMap[wrappedNative])) return;
        if (msg.sender == address(yieldAdapter)) return;
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) revert DexalotErrors.OnlyAdmin();
        if (!allowDeposit) revert PortfolioErrors.DepositsPaused();
        if (paused()) revert("Pausable: paused");
        if (nativeDepositsRestricted) {
            if (wrappedNative == bytes32(0)) revert PortfolioErrors.NativeDepositsNotSupported();
            IWrappedToken(address(tokenMap[wrappedNative])).deposit{value: msg.value}();
        }
    }

    // -------------------------------------------------------------------------
    // Admin Token & Custody Controls
    // -------------------------------------------------------------------------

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
            ITradePairs.AuctionMode.OFF,
            chainId,
            _l1Decimals,
            _symbol,
            bytes32(0),
            _symbol,
            false,
            0
        );

        _addToken(details, _fee, _gasSwapRatio);
        if (_symbol == native) {
            nativeDepositsRestricted = false;
        }
    }

    function _addToken(TokenDetails memory _details, uint256 _fee, uint256 _gasSwapRatio) internal override {
        super._addToken(_details, _fee, _gasSwapRatio);
        _setBridgeParam(_details.symbol, _fee, _gasSwapRatio, _details.symbol == bytes32("ALOT"));

        if (_details.symbol != native) {
            UtilsLibrary.checkNonZero(_details.tokenAddress);
            IERC20MetadataUpgradeable assetIERC20 = IERC20MetadataUpgradeable(_details.tokenAddress);
            if (UtilsLibrary.stringToBytes32(assetIERC20.symbol()) != _details.symbol) {
                revert PortfolioErrors.TokenSymbolMismatch();
            }
            if (assetIERC20.decimals() != _details.decimals) {
                revert PortfolioErrors.TokenDecimalsMismatch();
            }
            tokenMap[_details.symbol] = assetIERC20;
        }
    }

    function _removeToken(bytes32 _symbol, uint32 _chainId) internal virtual override {
        _chainId;
        TokenDetails storage tokenDetails = tokenDetailsMap[_symbol];
        if (tokenDetails.symbol != bytes32(0)) {
            IERC20Upgradeable token = tokenMap[_symbol];
            bool isNative = (_symbol == native);
            address assetAddr = isNative ? address(0) : address(token);
            uint256 bal = UtilsLibrary.getBalance(assetAddr, address(this));
            IYieldAdapter adapter = yieldAdapter;

            if (address(adapter) != address(0) && adapter.principalStaked(assetAddr) != 0) {
                revert DexalotErrors.NonZeroBalance();
            }
            if (bal != 0) {
                revert DexalotErrors.NonZeroBalance();
            }

            if (isNative) {
                nativeDepositsRestricted = true;
            } else {
                if (address(adapter) != address(0) && token.allowance(address(this), address(adapter)) > 0) {
                    token.safeApprove(address(adapter), 0);
                }
                delete tokenMap[_symbol];
            }
        }
        super._removeToken(_symbol, chainId);
    }

    function getToken(bytes32 _symbol) external view override returns (IERC20Upgradeable) {
        return tokenMap[_symbol];
    }

    function setWrappedNative(bytes32 _wrappedNative) external onlyRole(DEFAULT_ADMIN_ROLE) {
        wrappedNative = _wrappedNative;
    }

    /// @notice Local pause/unpause helpers so admin can pause without calling `portfolioBridge.pause()`
    function pauseLocal() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpauseLocal() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // -------------------------------------------------------------------------
    // Admin-Only Custody Deposits & Withdrawals (No Bridge Messaging)
    // -------------------------------------------------------------------------

    function depositNative(
        address payable _from,
        IPortfolioBridge.BridgeProvider
    ) external payable override whenNotPaused nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!allowDeposit) revert PortfolioErrors.DepositsPaused();
        UtilsLibrary.checkNonZero(_from);
        UtilsLibrary.checkNonZeroAmount(msg.value);

        bytes32 symbol = nativeDepositsRestricted ? wrappedNative : native;
        if (tokenDetailsMap[symbol].symbol == bytes32(0)) revert PortfolioErrors.NativeDepositsNotSupported();

        if (nativeDepositsRestricted) {
            IWrappedToken(address(tokenMap[wrappedNative])).deposit{value: msg.value}();
        }
        emit PortfolioUpdated(Tx.DEPOSIT, _from, symbol, msg.value, 0, 0, 0, _from);
    }

    function depositToken(
        address _from,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider
    ) external payable override whenNotPaused nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!allowDeposit) revert PortfolioErrors.DepositsPaused();
        UtilsLibrary.checkNonZero(_from);
        UtilsLibrary.checkNonZeroAmount(_quantity);
        if (tokenDetailsMap[_symbol].symbol == bytes32(0)) revert DexalotErrors.TokenNotSupported();

        tokenMap[_symbol].safeTransferFrom(msg.sender, address(this), _quantity);
        emit PortfolioUpdated(Tx.DEPOSIT, _from, _symbol, _quantity, 0, 0, 0, _from);
    }

    /**
     * @notice Withdraws `_quantity` of `_symbol` from custody back to `msg.sender` (admin only).
     *         Uses idle balance first, then pulls any shortfall from `yieldAdapter.onWithdraw`.
     */
    function withdraw(
        bytes32 _symbol,
        uint256 _quantity,
        bool _unwrap
    ) external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        UtilsLibrary.checkNonZeroAmount(_quantity);
        if (tokenDetailsMap[_symbol].symbol == bytes32(0)) revert DexalotErrors.TokenNotSupported();

        uint256 payout = _ensureLiquidity(_symbol, _quantity);
        bool unwrapToken = _unwrap && _symbol == wrappedNative;

        if (unwrapToken) {
            IWrappedToken(address(tokenMap[wrappedNative])).withdraw(payout);
        }

        if (_symbol == native || unwrapToken) {
            UtilsLibrary.sendNative(msg.sender, payout);
        } else {
            tokenMap[_symbol].safeTransfer(msg.sender, payout);
        }
        emit PortfolioUpdated(Tx.WITHDRAW, msg.sender, _symbol, payout, 0, 0, 0, msg.sender);
    }

    /// @notice Disabled — no bridge messages are processed in this custody-only build
    function processXFerPayload(IPortfolio.XFER calldata) external pure override {
        revert PortfolioErrors.UnsupportedTransactionType();
    }

    // -------------------------------------------------------------------------
    // Yield Adapter Management & Callbacks
    // -------------------------------------------------------------------------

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

    function pullNativeForYield(uint256 _amount) external override onlyYieldAdapter {
        UtilsLibrary.sendNative(msg.sender, _amount);
    }

    function creditYieldToBridgeFees(bytes32 _symbol, uint256 _amount) external payable override onlyYieldAdapter {
        _creditBridgeFees(_symbol, _amount);
    }

    function fundBridgeFeeBuffer(
        bytes32 _symbol,
        uint256 _amount
    ) external payable override nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_symbol == native && nativeDepositsRestricted) revert PortfolioErrors.NativeDepositsNotSupported();
        _creditBridgeFees(_symbol, _amount);
    }

    function collectBridgeFees(bytes32[] calldata _symbols) external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        for (uint256 i = 0; i < _symbols.length; ++i) {
            if (!tokenList.contains(_symbols[i])) revert DexalotErrors.TokenNotSupported();
            uint256 bcf = bridgeFeeCollected[_symbols[i]];
            if (bcf > 0) {
                bridgeFeeCollected[_symbols[i]] = 0;
                _symbols[i] == native
                    ? UtilsLibrary.sendNative(msg.sender, bcf)
                    : tokenMap[_symbols[i]].safeTransfer(msg.sender, bcf);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Internal Liquidity & Fee Buffer Helpers
    // -------------------------------------------------------------------------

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
        uint256 withdrawn = (address(adapter) != address(0) && adapter.principalStaked(tokenAddr) > 0)
            ? adapter.onWithdraw(tokenAddr, shortfall)
            : 0;

        if (shortfall > withdrawn) {
            uint256 dust = shortfall - withdrawn;
            uint256 maxDust = UtilsLibrary.maxRoundingDust(tokenDetailsMap[_symbol].decimals);
            if (dust > maxDust) {
                revert PortfolioErrors.YieldWithdrawalShortfall();
            }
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

    // -------------------------------------------------------------------------
    // Interface Stubs (No PortfolioBridge Dependency)
    // -------------------------------------------------------------------------

    function getDefaultBridgeProvider() external pure override returns (IPortfolioBridge.BridgeProvider) {
        return IPortfolioBridge.BridgeProvider(0);
    }

    function getMinDepositAmount(bytes32) external pure override returns (uint256) {
        return 0;
    }
}
