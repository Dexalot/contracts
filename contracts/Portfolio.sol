// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.17;

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlEnumerableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/structs/EnumerableSetUpgradeable.sol";
import "./library/UtilsLibrary.sol";
import "./library/DexalotErrors.sol";
import "./library/PortfolioErrors.sol";
import "./interfaces/IPortfolio.sol";
import "./interfaces/ITradePairs.sol";
import "./interfaces/IPortfolioBridge.sol";

/**
 * @title Abstract contract to be inherited in PortfolioMain and PortfolioSub
 * @notice Dexalot is omnichain and ERC20less. As of November 2024, it is connected to Avalanche C-Chain
 * (mainnet), Dexalot L1 (previously subnet), Arbitrum, Base, and Gunzilla L1.
 * Dexalot's contracts don't bridge any coins or tokens among chains, but rather lock them in
 * the PortfolioMain contract on the originating chain and communicate the users' holdings to its
 * counterpart smart contracts on Dexalot L1 for trading without deploying ERC20 contracts on Dexalot L1.
 * Dexalot is bridge-agnostic and supports ICM and LayerZero.
 * Because of this architecture, a Dexalot L1 wallet only houses ALOT ("Gas Tank"), while all trading
 * assets are handled inside PortfolioSub on the L1.
 * PortfolioBridgeMain and PortfolioBridgeSub are bridge aggregators sending/receiving generic messages
 * using active bridge transports.
 * @dev Shared logic for PortfolioMain and PortfolioSub.
 * It is perfectly sufficient for your trading application to interface with only the Dexalot L1
 * and use Dexalot frontend to perform deposit/withdraw operations manually.
 * If your trading application has a business need to deposit/withdraw more often, then your app
 * will need to integrate with the PortfolioMain contract in the mainnets as well to fully automate
 * your flow.
 * Exchange needs to have DEFAULT_ADMIN_ROLE on this contract.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

abstract contract Portfolio is
    Initializable,
    AccessControlEnumerableUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    IPortfolio
{
    using EnumerableSetUpgradeable for EnumerableSetUpgradeable.Bytes32Set;

    /// @notice Denominator for rate calculations (changed from 10K to 100K in May 2024 release for volume rebates; used in PortfolioSub)
    uint256 public constant TENK = 100000;

    /// @notice Controls whether deposits are currently enabled
    bool public allowDeposit;

    /// @notice Mapping from token symbol to bridge parameters (fee, gasSwapRatio, usedForGasSwap)
    mapping(bytes32 => BridgeParams) public bridgeParams;

    /// @notice Active PortfolioBridge contract reference
    IPortfolioBridge public portfolioBridge;

    /// @notice Native gas token symbol of the deployed chain (e.g., AVAX on mainnet, ALOT on Dexalot L1)
    bytes32 public native;

    /// @notice Chain ID of the blockchain this contract is deployed on
    uint32 internal chainId;

    /// @notice Set of all token symbols registered in the portfolio
    EnumerableSetUpgradeable.Bytes32Set internal tokenList;

    /// @notice Mapping from token symbol to TokenDetails
    mapping(bytes32 => TokenDetails) public tokenDetailsMap;

    /// @notice Mapping from symbolId (symbol + srcChainId) to token symbol
    mapping(bytes32 => bytes32) public tokenDetailsMapById;

    bytes32 public constant PORTFOLIO_BRIDGE_ROLE = keccak256("PORTFOLIO_BRIDGE_ROLE");

    event ParameterUpdated(bytes32 indexed pair, string _param, uint256 _oldValue, uint256 _newValue);
    event AddressSet(string indexed name, string actionName, address oldAddress, address newAddress);
    event RoleUpdated(string indexed name, string actionName, bytes32 updatedRole, address updatedAddress);

    // WARNING: STORAGE LAYOUT FROZEN — DO NOT ADD, REMOVE, OR REORDER STATE VARIABLES (OR ADD A `__gap`) HERE.
    // `Portfolio` has no storage gap and is inherited by deployed upgradeable proxies (`PortfolioMain` and `PortfolioSub`).
    // Any new storage variable in this base contract will shift child contract storage slots and corrupt live proxy state.
    // - `constant` / `immutable` declarations are safe (they do not occupy storage slots).
    // - For new mutable state, either append to the leaf contracts (`PortfolioMain` / `PortfolioSub`) or use unstructured/ERC-7201 storage.

    /**
     * @notice Initializer function for upgradeable Portfolio
     * @dev Grants `DEFAULT_ADMIN_ROLE` to `msg.sender`
     * @param _native Native token symbol of the network (AVAX on mainnet, ALOT on Dexalot L1)
     * @param _chainId Chain ID of the network
     */
    function initialize(bytes32 _native, uint32 _chainId) public virtual onlyInitializing {
        __AccessControl_init();
        __Pausable_init();
        __ReentrancyGuard_init();

        _setupRole(DEFAULT_ADMIN_ROLE, msg.sender);
        allowDeposit = true;
        native = _native;
        chainId = _chainId;
    }

    /**
     * @notice Sets the portfolio bridge contract address
     * @dev Only callable by admin. Revokes `PORTFOLIO_BRIDGE_ROLE` from the previous bridge and grants it to the new one.
     * @param _portfolioBridge New portfolio bridge contract address
     */
    function setPortfolioBridge(address _portfolioBridge) external onlyRole(DEFAULT_ADMIN_ROLE) {
        address oldBridge = address(portfolioBridge);
        if (hasRole(PORTFOLIO_BRIDGE_ROLE, oldBridge)) {
            super.revokeRole(PORTFOLIO_BRIDGE_ROLE, oldBridge);
        }
        portfolioBridge = IPortfolioBridge(_portfolioBridge);
        grantRole(PORTFOLIO_BRIDGE_ROLE, _portfolioBridge);
        emit AddressSet("PORTFOLIO", "SET-PORTFOLIOBRIDGE", oldBridge, _portfolioBridge);
    }

    /**
     * @notice Revokes an access control role from `_address`
     * @dev Only callable by admin. Ensures at least one member remains in `DEFAULT_ADMIN_ROLE` and `PORTFOLIO_BRIDGE_ROLE`.
     * @param _role Role to be revoked
     * @param _address Address to revoke the role from
     */
    function revokeRole(
        bytes32 _role,
        address _address
    ) public override(AccessControlUpgradeable, IAccessControlUpgradeable) onlyRole(DEFAULT_ADMIN_ROLE) {
        _checkNonZero(_address);
        if (_role == DEFAULT_ADMIN_ROLE || _role == PORTFOLIO_BRIDGE_ROLE) {
            if (getRoleMemberCount(_role) <= 1) {
                if (_role == DEFAULT_ADMIN_ROLE) revert DexalotErrors.CannotRemoveLastAdmin();
                revert PortfolioErrors.UseSetPortfolioBridge();
            }
        }

        super.revokeRole(_role, _address);
        emit RoleUpdated("PORTFOLIO", "REMOVE-ROLE", _role, _address);
    }

    /**
     * @notice Returns the native token symbol of the chain
     * @return bytes32 Symbol of the native token
     */
    function getNative() external view override returns (bytes32) {
        return native;
    }

    /**
     * @notice Returns the chain ID of the deployed network
     * @return uint32 Chain ID
     */
    function getChainId() external view override returns (uint32) {
        return chainId;
    }

    /**
     * @notice Pauses both `portfolioBridge` and this contract
     * @dev Only callable by admin
     */
    function pause() external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
        if (!PausableUpgradeable(address(portfolioBridge)).paused()) {
            portfolioBridge.pause();
        }
    }

    /**
     * @notice Unpauses both `portfolioBridge` and this contract
     * @dev Only callable by admin
     */
    function unpause() external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
        if (PausableUpgradeable(address(portfolioBridge)).paused()) {
            portfolioBridge.unpause();
        }
    }

    /**
     * @notice Enables or disables deposit functionality
     * @dev Only callable by admin
     * @param _depositPause True to pause deposits, false to allow deposits
     */
    function pauseDeposit(bool _depositPause) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        allowDeposit = !_depositPause;
    }

    /**
     * @notice Sets the bridge fee, `gasSwapRatio` per ALOT, and `usedForGasSwap` flag for `_symbol`
     * @dev Callable by `DEFAULT_ADMIN_ROLE` or `PORTFOLIO_BRIDGE_ROLE`
     * @param _symbol Symbol of the token
     * @param _fee Bridge fee to set
     * @param _gasSwapRatio Amount of token to swap per ALOT
     * @param _usedForGasSwap Whether the token can be used for gas swaps
     */
    function setBridgeParam(bytes32 _symbol, uint256 _fee, uint256 _gasSwapRatio, bool _usedForGasSwap) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(PORTFOLIO_BRIDGE_ROLE, msg.sender)) {
            revert DexalotErrors.OnlyAdmin();
        }
        _setBridgeParam(_symbol, _fee, _gasSwapRatio, _usedForGasSwap);
    }

    /**
     * @notice Internal helper setting bridge fee and gas swap parameters for `_symbol`
     * @dev For ALOT, `gasSwapRatio` is locked to 1:1 (`1e18`) and `usedForGasSwap` is always `true`.
     * @param _symbol Symbol of the token
     * @param _fee Bridge fee to set
     * @param _gasSwapRatio Amount of token to swap per ALOT
     * @param _usedForGasSwap Whether the token can be used for gas swaps
     */
    function _setBridgeParam(
        bytes32 _symbol,
        uint256 _fee,
        uint256 _gasSwapRatio,
        bool _usedForGasSwap
    ) internal virtual {
        BridgeParams storage bridgeParam = bridgeParams[_symbol];
        emit ParameterUpdated(_symbol, "P-SET-BRIDGEPARAM", bridgeParam.gasSwapRatio, _gasSwapRatio);
        bridgeParam.fee = _fee;

        if (_symbol != bytes32("ALOT")) {
            bridgeParam.gasSwapRatio = _gasSwapRatio;
            bridgeParam.usedForGasSwap = _usedForGasSwap;
        } else if (bridgeParam.gasSwapRatio == 0) {
            // For ALOT gasSwapRatio is fixed at 1:1 at all times and cannot be changed
            bridgeParam.gasSwapRatio = 1e18;
            bridgeParam.usedForGasSwap = true;
        }
    }

    /**
     * @notice Internal helper that registers a new token in the portfolio
     * @param _details Token metadata and configuration
     */
    function _addToken(TokenDetails memory _details, uint256, uint256) internal virtual {
        TokenDetails storage tokenDetails = tokenDetailsMap[_details.symbol];
        if (tokenDetails.symbol != bytes32(0)) revert DexalotErrors.TokenAlreadyExists();
        if (_details.decimals == 0) revert PortfolioErrors.ZeroDecimalsNotAllowed();
        if (_details.symbol == bytes32(0)) revert DexalotErrors.TokenNotSupported();

        bytes32 symbolId = UtilsLibrary.getIdForToken(_details.symbol, _details.srcChainId);

        tokenDetails.auctionMode = _details.auctionMode;
        tokenDetails.decimals = _details.decimals;
        tokenDetails.l1Decimals = _details.l1Decimals;
        tokenDetails.tokenAddress = _details.tokenAddress;
        tokenDetails.srcChainId = _details.srcChainId;
        tokenDetails.symbol = _details.symbol;
        tokenDetails.symbolId = symbolId;
        tokenDetails.isVirtual = _details.isVirtual;
        // sourceChainSymbol is always equal to symbol for Portfolios (differs only in PortfolioBridgeSub)
        tokenDetails.sourceChainSymbol = _details.symbol;

        tokenList.add(_details.symbol);
        tokenDetailsMapById[symbolId] = _details.symbol;
        emit ParameterUpdated(_details.symbol, "P-ADDTOKEN", _details.decimals, uint256(_details.auctionMode));
    }

    /**
     * @notice Removes a token from the portfolio
     * @dev Only callable by admin while paused. Ensure no in-flight deposit/withdraw messages exist.
     * @param _symbol Symbol of the token
     * @param _srcChainId Source chain ID (always local mainnet chain ID for PortfolioMain)
     */
    function removeToken(
        bytes32 _symbol,
        uint32 _srcChainId
    ) external virtual override whenPaused onlyRole(DEFAULT_ADMIN_ROLE) {
        _removeToken(_symbol, _srcChainId);
    }

    /**
     * @notice Internal helper that deletes token state from base portfolio mappings
     * @dev Overridden in `PortfolioMain` to validate zero balances/allowances before deletion,
     *      and called by `PortfolioSub.removeToken` after multi-chain bridge inventory checks.
     * @param _symbol Symbol of the token
     * @param _srcChainId Source chain ID associated with the token entry
     */
    function _removeToken(bytes32 _symbol, uint32 _srcChainId) internal virtual {
        tokenList.remove(_symbol);
        delete tokenDetailsMap[_symbol];
        delete tokenDetailsMapById[UtilsLibrary.getIdForToken(_symbol, _srcChainId)];
        delete bridgeParams[_symbol];
        emit ParameterUpdated(_symbol, "P-REMOVETOKEN", 0, 0);
    }

    /**
     * @notice Returns all token symbols registered in the portfolio
     * @return bytes32[] Array of token symbols
     */
    function getTokenList() external view override returns (bytes32[] memory) {
        return tokenList.values();
    }

    /**
     * @notice Returns the token details for `_symbol`
     * @dev On Dexalot L1 (subnet), `tokenAddress` is always `address(0)` because ERC-20 contracts are not deployed on L1.
     * @param _symbol Symbol of the token
     * @return TokenDetails Struct containing decimals, addresses, and chain metadata
     */
    function getTokenDetails(bytes32 _symbol) external view override returns (TokenDetails memory) {
        return tokenDetailsMap[_symbol];
    }

    /**
     * @notice Returns the token details for `_symbolId`
     * @param _symbolId Unique token identifier (`symbol` + `srcChainId`)
     * @return TokenDetails Struct containing decimals, addresses, and chain metadata
     */
    function getTokenDetailsById(bytes32 _symbolId) external view override returns (TokenDetails memory) {
        return tokenDetailsMap[tokenDetailsMapById[_symbolId]];
    }

    /**
     * @notice Returns the bridge fee for the given bridge provider, destination chain, token, and quantity
     * @dev Delegates to `portfolioBridge.getBridgeFee` (includes withdrawal fee on PortfolioSub)
     * @param _bridge Bridge provider enum
     * @param _dstChainListOrgChainId Destination chain ID
     * @param _symbol Symbol of the token
     * @param _quantity Quantity of the token
     * @param _sender Sender address
     * @param _options Encoded transfer options
     * @return bridgeFee Calculated bridge fee
     */
    function getBridgeFee(
        IPortfolioBridge.BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes32 _symbol,
        uint256 _quantity,
        address _sender,
        bytes1 _options
    ) public view returns (uint256 bridgeFee) {
        return portfolioBridge.getBridgeFee(_bridge, _dstChainListOrgChainId, _symbol, _quantity, _sender, _options);
    }

    /**
     * @notice Sets the Dexalot L1 decimals for `_symbol`
     * @dev Only callable by admin
     * @param _symbol Symbol of the token
     * @param _l1Decimals Decimals of the token on Dexalot L1
     */
    function setL1Decimals(bytes32 _symbol, uint8 _l1Decimals) external onlyRole(DEFAULT_ADMIN_ROLE) {
        tokenDetailsMap[_symbol].l1Decimals = _l1Decimals;
    }

    /**
     * @notice Reverts if `_addr` is `address(0)`
     * @dev Shared helper to avoid repeating `DexalotErrors.ZeroAddress()` across child contracts
     * @param _addr Address to validate
     */
    function _checkNonZero(address _addr) internal pure {
        if (_addr == address(0)) revert DexalotErrors.ZeroAddress();
    }

    /**
     * @notice Rejects calls to non-existent function selectors
     */
    fallback() external payable {
        revert DexalotErrors.UnknownFunction();
    }

    /**
     * @notice Receives direct native token transfers and routes them to `_handleReceive`
     */
    receive() external payable {
        _handleReceive();
    }

    /**
     * @notice Processes an incoming XFER message from the bridge
     * @dev Overridden in PortfolioMain and PortfolioSub
     * @param _xfer Cross-chain transfer payload
     */
    function processXFerPayload(IPortfolio.XFER calldata _xfer) external virtual override;

    /**
     * @notice Deposits native tokens into the portfolio
     * @dev Overridden in PortfolioMain and PortfolioSub
     * @param _from Address of the depositor
     * @param _bridge Bridge provider enum
     */
    function depositNative(
        address payable _from,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable virtual override;

    /**
     * @notice Handles incoming native transfers received via `receive()`
     * @dev Defaults to calling `depositNative` with the default bridge provider
     */
    function _handleReceive() internal virtual {
        this.depositNative{value: msg.value}(payable(msg.sender), portfolioBridge.getDefaultBridgeProvider());
    }
}
