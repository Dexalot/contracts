// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.25;

import "./interfaces/IPortfolioBridgeSub.sol";
import "./interfaces/IDelayedTransfers.sol";
import "./PortfolioBridgeMain.sol";
import "./interfaces/IInventoryManager.sol";
import "./library/UtilsLibrary.sol";
import "./library/DexalotErrors.sol";
import "./library/PortfolioErrors.sol";
import "./library/PortfolioBridgeErrors.sol";

/**
 * @title   PortfolioBridgeSub
 * @notice  Bridge aggregator, multi-chain inventory tracker, and message relayer for the Dexalot L1 (subnet).
 *          Enforces withdrawal volume/threshold limits via `DelayedTransfers` and calculates dynamic withdrawal
 *          bridge fees via `InventoryManager`.
 * @dev     Unlike `PortfolioBridgeMain`, `PortfolioBridgeSub` maintains per-chain token metadata in
 *          `tokenDetailsMapById` and `tokenInfoMapBySymbolChainId`. Inbound host-chain symbols are mapped to a
 *          standardized Dexalot L1 symbol plus a chain-tagged `symbolId` (e.g. `USDt` from Avalanche C-Chain ->
 *          `symbol = USDT`, `symbolId = USDT43114`) so liquidity from multiple chains can trade on a unified book
 *          while tracking per-chain inventory independently. Outbound withdrawals reverse this mapping back to
 *          the destination chain's expected token symbol.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract PortfolioBridgeSub is PortfolioBridgeMain, IPortfolioBridgeSub {
    using EnumerableSetUpgradeable for EnumerableSetUpgradeable.Bytes32Set;
    using EnumerableMapUpgradeable for EnumerableMapUpgradeable.UintToUintMap;

    uint256 public constant TENK = 10000;
    uint16 public constant DEFAULT_MAX_BRIDGE_FEE_CAP = 100;

    // key is symbolId (symbol + srcChainId)
    mapping(bytes32 => IPortfolio.TokenDetails) private tokenDetailsMapById;

    // key is Dexalot L1(subnet) symbol then chainlistOrgid of the mainnet the token is added from.
    // the symbolId and bridgeFee of each destination is different
    // symbol => chainId => { symbolId, bridgeFee }
    mapping(bytes32 => mapping(uint32 => TokenDestinationInfo)) private tokenInfoMapBySymbolChainId;

    // bridgeProvider => multiplier, used to discount the bridge fee for certain bridges
    mapping(BridgeProvider => uint256) private bridgeFeeMultipler;

    // Add by symbolId rather than symbol
    EnumerableSetUpgradeable.Bytes32Set private tokenListById;
    IDelayedTransfers public delayedTransfers;
    IInventoryManager public inventoryManager;

    // option => standard bridge fee multiplier
    mapping(uint256 => uint256) public optionsGasCost;

    /**
     * @notice  Returns the contract version.
     * @return  bytes32 Semantic version encoded as bytes32 ("5.0.0").
     */
    // solhint-disable-next-line func-name-mixedcase
    function VERSION() public pure override returns (bytes32) {
        return bytes32("5.0.0");
    }

    /**
     * @notice  Registers a host-chain token mapping in `PortfolioBridgeSub`.
     * @dev     Callable by BRIDGE_USER_ROLE (PortfolioSub), DEFAULT_ADMIN_ROLE, or `address(this)` (via `_addNativeToken`).
     *          `_subnetSymbol` must already exist in `PortfolioSub`. Multiple source chains can map to the same
     *          `_subnetSymbol` using distinct `(srcChainSymbol, srcChainId)` pairs.
     * @param   _srcChainSymbol  Token symbol on the source/host chain.
     * @param   _tokenAddress    Token contract address on the host chain, or address(0) for native gas tokens.
     * @param   _srcChainId      Host chain's Chainlist.org chain ID.
     * @param   _decimals        Token decimals on the host chain.
     * @param   _l1Decimals      Token decimals on the Dexalot L1 (subnet).
     * @param   _subnetSymbol    Standardized Dexalot L1 (subnet) symbol shared across chains.
     * @param   _bridgeFee       Initial base bridge fee denominated in the token's L1 decimals.
     */
    function addToken(
        bytes32 _srcChainSymbol,
        address _tokenAddress,
        uint32 _srcChainId,
        uint8 _decimals,
        uint8 _l1Decimals,
        ITradePairs.AuctionMode,
        bytes32 _subnetSymbol,
        uint256 _bridgeFee
    ) external override {
        if (
            !(hasRole(BRIDGE_USER_ROLE, msg.sender) ||
                hasRole(DEFAULT_ADMIN_ROLE, msg.sender) ||
                msg.sender == address(this)) // called by addNativeToken function
        ) {
            revert DexalotErrors.UnauthorizedCaller();
        }

        IPortfolio.TokenDetails memory subnetToken = portfolio.getTokenDetails(_subnetSymbol);
        // subnetToken.symbol from PortfolioSub is the Dexalot L1(subnet) symbol in all mappings in the PortfolioBridgeSub
        if (subnetToken.symbol != _subnetSymbol) {
            revert PortfolioBridgeErrors.SubnetSymbolMismatch();
        }
        bytes32 symbolId = UtilsLibrary.getIdForToken(_srcChainSymbol, _srcChainId);

        if (!tokenListById.contains(symbolId)) {
            tokenListById.add(symbolId);

            IPortfolio.TokenDetails storage tokenDetails = tokenDetailsMapById[symbolId];
            // tokenDetails.auctionMode = _mode; // irrelevant in this context
            tokenDetails.decimals = _decimals;
            tokenDetails.l1Decimals = _l1Decimals;
            tokenDetails.tokenAddress = _tokenAddress;
            tokenDetails.srcChainId = _srcChainId;
            tokenDetails.symbol = _subnetSymbol;
            tokenDetails.symbolId = symbolId;
            tokenDetails.sourceChainSymbol = _srcChainSymbol;
            // All Dexalot L1(subnet) tokens in the portfolioBridgeSub are not virtual
            tokenDetails.isVirtual = _subnetSymbol == portfolio.getNative() && _srcChainId == portfolio.getChainId()
                ? false
                : true;
            tokenInfoMapBySymbolChainId[_subnetSymbol][_srcChainId] = TokenDestinationInfo(
                symbolId,
                uint240(_bridgeFee),
                DEFAULT_MAX_BRIDGE_FEE_CAP
            );
        }
    }

    /**
     * @notice  Removes a host-chain token mapping from `tokenDetailsMapById` and `tokenInfoMapBySymbolChainId`.
     * @dev     Callable by BRIDGE_USER_ROLE or DEFAULT_ADMIN_ROLE while paused. Reverts if `InventoryManager`
     *          still holds non-zero inventory for `symbolId`. The Dexalot L1 native gas token cannot be removed.
     * @param   _srcChainSymbol  Token symbol on the source/host chain.
     * @param   _srcChainId      Host chain's Chainlist.org chain ID.
     * @param   _subnetSymbol    Dexalot L1 (subnet) symbol of the token.
     * @return  deleted          True if the token entry existed and was removed, false otherwise.
     */
    function removeToken(
        bytes32 _srcChainSymbol,
        uint32 _srcChainId,
        bytes32 _subnetSymbol
    ) external override whenPaused returns (bool deleted) {
        if (!(hasRole(BRIDGE_USER_ROLE, msg.sender) || hasRole(DEFAULT_ADMIN_ROLE, msg.sender))) {
            revert DexalotErrors.UnauthorizedCaller();
        }
        bytes32 symbolId = UtilsLibrary.getIdForToken(_srcChainSymbol, _srcChainId);
        if (
            // We can't remove the native that was added from current chainId,
            // but the native symbol added from a mainnet can be removed.
            // ALOT added from Avalanche ALOT43114 can be removed not ALOT added from the Dexalot L1(subnet)
            tokenListById.contains(symbolId) &&
            !(_subnetSymbol == portfolio.getNative() && _srcChainId == portfolio.getChainId())
        ) {
            if (!inventoryManager.remove(_subnetSymbol, symbolId)) {
                revert PortfolioBridgeErrors.NonZeroInventory();
            }
            delete (tokenDetailsMapById[symbolId]);
            delete (tokenInfoMapBySymbolChainId[_subnetSymbol][_srcChainId]);
            tokenListById.remove(symbolId);
            deleted = true;
        }
    }

    /**
     * @notice  Updates the Dexalot L1 (subnet) decimals for a registered `symbolId`.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _symbolId    Chain-tagged symbol identifier (`symbol + srcChainId`).
     * @param   _l1Decimals  New Dexalot L1 decimals value.
     */
    function setL1Decimals(bytes32 _symbolId, uint8 _l1Decimals) external onlyRole(DEFAULT_ADMIN_ROLE) {
        tokenDetailsMapById[_symbolId].l1Decimals = _l1Decimals;
    }

    /**
     * @notice  Registers the Dexalot L1 native gas token in `PortfolioBridgeSub` during `setPortfolio`.
     * @dev     Fetches native token metadata from `PortfolioSub` and invokes `this.addToken` with 0 bridge fee.
     */
    function _addNativeToken() internal override {
        IPortfolio.TokenDetails memory t = portfolio.getTokenDetails(portfolio.getNative());
        this.addToken(
            t.symbol,
            t.tokenAddress,
            t.srcChainId,
            t.decimals,
            t.decimals,
            ITradePairs.AuctionMode.OFF,
            t.symbol,
            0
        );
    }

    /**
     * @notice  Resolves the host-chain destination symbol and `symbolId` for a Dexalot L1 symbol and target chain.
     * @dev     Reverts with `TokenNotSupported` if `_subnetSymbol` is not mapped for `_dstChainListOrgChainId`.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _subnetSymbol            Dexalot L1 (subnet) symbol of the token.
     * @return  dstSymbol                Token symbol expected by the destination host chain.
     * @return  dstSymbolId              Chain-tagged `symbolId` used for inventory accounting.
     */
    function _getDestChainSymbol(
        uint32 _dstChainListOrgChainId,
        bytes32 _subnetSymbol
    ) private view returns (bytes32 dstSymbol, bytes32 dstSymbolId) {
        dstSymbolId = tokenInfoMapBySymbolChainId[_subnetSymbol][_dstChainListOrgChainId].symbolId;
        dstSymbol = tokenDetailsMapById[dstSymbolId].sourceChainSymbol;
        if (dstSymbol == bytes32(0)) {
            revert DexalotErrors.TokenNotSupported();
        }
    }

    /**
     * @notice  Returns the withdrawal bridge fees across all supported host chains for a Dexalot L1 token.
     * @dev     Entries for chains that do not support `_symbol` or `_bridge`, or whose `calculateWithdrawalFee`
     *          reverts (e.g. insufficient inventory), are left as 0 in the returned arrays.
     * @param   _bridge     Bridge provider to quote.
     * @param   _symbol     Dexalot L1 (subnet) symbol of the token.
     * @param   _quantity   Withdrawal amount in L1 decimals.
     * @param   _sender     Address initiating the withdrawal.
     * @param   _options    Bitmask of custom withdrawal options (`IPortfolio.Options`).
     * @return  bridgeFees  Array of total bridge fees (denominated in `_symbol`) per chain index.
     * @return  chainIds    Array of corresponding Chainlist.org chain IDs per chain index.
     */
    function getAllBridgeFees(
        BridgeProvider _bridge,
        bytes32 _symbol,
        uint256 _quantity,
        address _sender,
        bytes1 _options
    ) external view returns (uint256[] memory bridgeFees, uint32[] memory chainIds) {
        uint256 numChains = supportedChains.length();
        bridgeFees = new uint256[](numChains);
        chainIds = new uint32[](numChains);
        for (uint256 i = 0; i < numChains; ++i) {
            (uint256 chainId256, uint256 supportedBridges) = supportedChains.at(i);
            uint32 chainId = uint32(chainId256);
            XferShort memory withdrawal = XferShort(_symbol, bytes32(0), _quantity, _sender);
            withdrawal.symbolId = tokenInfoMapBySymbolChainId[_symbol][chainId].symbolId;

            if (withdrawal.symbolId == bytes32(0) || (supportedBridges & (1 << uint8(_bridge))) == 0) {
                continue;
            }
            try inventoryManager.calculateWithdrawalFee(withdrawal) returns (uint256 invFee) {
                chainIds[i] = chainId;
                bridgeFees[i] = _calcBridgeFee(withdrawal, _bridge, chainId, invFee, _options);
            } catch {
                continue;
            }
        }
    }

    /**
     * @notice  Sets the base bridge fees for a batch of Dexalot L1 symbols targeting `_dstChainListOrgChainId`.
     * @dev     Only callable by BRIDGE_ADMIN_ROLE. Reverts if array lengths differ.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _tokens                  Array of Dexalot L1 (subnet) token symbols.
     * @param   _bridgeFees              Array of base bridge fees denominated in each token's L1 decimals.
     */
    function setBridgeFees(
        uint32 _dstChainListOrgChainId,
        bytes32[] calldata _tokens,
        uint240[] calldata _bridgeFees
    ) external override onlyRole(BRIDGE_ADMIN_ROLE) {
        if (_tokens.length != _bridgeFees.length) {
            revert DexalotErrors.ArrayLengthMismatch();
        }
        for (uint256 i = 0; i < _tokens.length; ++i) {
            tokenInfoMapBySymbolChainId[_tokens[i]][_dstChainListOrgChainId].bridgeFee = _bridgeFees[i];
        }
        emit BridgeFeeUpdated(_dstChainListOrgChainId, _tokens, _bridgeFees);
    }

    /**
     * @notice  Resolves the Dexalot L1 (subnet) symbol and `symbolId` from a source chain ID and host symbol.
     * @dev     Reverts with `TokenNotSupported` if the resulting `symbolId` is not registered.
     * @param   _chainListOrgChainId  Source Chainlist.org chain ID.
     * @param   _symbol               Token symbol from the source host chain.
     * @return  subnetSymbol          Standardized Dexalot L1 (subnet) symbol.
     * @return  symbolId              Chain-tagged `symbolId` (`_symbol + _chainListOrgChainId`).
     */
    function _getSymbolMappings(
        uint32 _chainListOrgChainId,
        bytes32 _symbol
    ) private view returns (bytes32 subnetSymbol, bytes32 symbolId) {
        symbolId = UtilsLibrary.getIdForToken(_symbol, _chainListOrgChainId);
        subnetSymbol = tokenDetailsMapById[symbolId].symbol;
        if (subnetSymbol == bytes32(0)) {
            revert DexalotErrors.TokenNotSupported();
        }
    }

    /**
     * @notice  Returns the stored `IPortfolio.TokenDetails` metadata for a given `_symbolId`.
     * @dev     `tokenAddress` reflects the token's address on its host chain (or address(0) for native tokens).
     * @param   _symbolId     Chain-tagged symbol identifier (`symbol + srcChainId`).
     * @return  TokenDetails  Token metadata struct stored in `tokenDetailsMapById`.
     */
    function getTokenDetails(bytes32 _symbolId) external view returns (IPortfolio.TokenDetails memory) {
        return tokenDetailsMapById[_symbolId];
    }

    /**
     * @notice  Returns all registered `symbolId` entries in `PortfolioBridgeSub`.
     * @return  bytes32[]  Array of registered `symbolId` values.
     */
    function getTokenList() external view override returns (bytes32[] memory) {
        bytes32[] memory tokens = new bytes32[](tokenListById.length());
        for (uint256 i = 0; i < tokenListById.length(); ++i) {
            tokens[i] = tokenListById.at(i);
        }
        return tokens;
    }

    /**
     * @notice  Validates rate/volume limits and dispatches an outbound withdrawal XFER message from Dexalot L1.
     * @dev     Only callable by BRIDGE_USER_ROLE when not paused. Rejects `CCTRADE` messages, updates rolling
     *          volume via `delayedTransfers.updateVolume`, and queues the transfer in `DelayedTransfers` if
     *          single-transaction thresholds are exceeded; otherwise dispatches immediately.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _bridge                  Bridge provider to send through.
     * @param   _xfer                    XFER withdrawal struct to send.
     * @param   _userFeePayer            Address of the user initiating the withdrawal (used for inventory tracking).
     */
    function sendXChainMessage(
        uint32 _dstChainListOrgChainId,
        BridgeProvider _bridge,
        IPortfolio.XFER memory _xfer,
        address _userFeePayer
    ) external payable virtual override nonReentrant whenNotPaused onlyRole(BRIDGE_USER_ROLE) {
        // Cross chain transfers are not supported in the Dexalot L1(subnet) currently
        if (_xfer.transaction == IPortfolio.Tx.CCTRADE) {
            revert PortfolioBridgeErrors.CrossChainTradeNotSupported();
        }
        // Volume threshold check for multiple small transfers within a given amount of time
        // Used only for withdrawals from the Dexalot L1(subnet).
        // Reverts if breached. Does not add to delayTranfer.
        delayedTransfers.updateVolume(_xfer.symbol, _xfer.quantity);

        // Check individual thresholds again for withdrawals. And set them in delayed transfer if necessary.
        if (delayedTransfers.checkThresholds(_xfer, _dstChainListOrgChainId)) {
            _sendXChainMessage(_dstChainListOrgChainId, _bridge, _xfer, _userFeePayer);
        }
    }

    /**
     * @notice  Sets the bridge fee surcharge multiplier (in bps of `TENK`) for a withdrawal option flag.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _option         Option enum value (`IPortfolio.Options`).
     * @param   _gasMultiplier  Surcharge multiplier in basis points (`TENK` = 100%).
     */
    function setOptionGasCost(
        IPortfolio.Options _option,
        uint256 _gasMultiplier
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        optionsGasCost[uint256(_option)] = _gasMultiplier;
        emit OptionsGasCostUpdated(_option, _gasMultiplier);
    }

    /**
     * @notice  Translates the Dexalot L1 symbol to the destination host symbol, sends the message via `super._sendXChainMessage`,
     *          and updates per-chain inventory accounting.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _bridge                  Bridge provider to send through.
     * @param   _xfer                    XFER message struct (with `symbol` initially set to the subnet symbol).
     * @param   _userFeePayer            User address associated with the transfer, or address(0) for delayed execution.
     */
    function _sendXChainMessage(
        uint32 _dstChainListOrgChainId,
        BridgeProvider _bridge,
        IPortfolio.XFER memory _xfer,
        address _userFeePayer
    ) internal virtual override {
        bytes32 subnetSymbol = _xfer.symbol;
        bytes32 destSymbolId;
        // _xfer.symbol is overridden with the symbol the destination expects in the below method
        (_xfer.symbol, destSymbolId) = _getDestChainSymbol(_dstChainListOrgChainId, _xfer.symbol);
        super._sendXChainMessage(_dstChainListOrgChainId, _bridge, _xfer, _userFeePayer);
        // overwrite the _xfer.symbol with symbolId for proper inventory calculations
        _xfer.symbol = destSymbolId;
        // _userFeePayer = dexalot l1 from address for withdrawals
        _updateInventoryBySource(subnetSymbol, _xfer, _userFeePayer);
    }

    /**
     * @notice  Increments or decrements multi-chain inventory in `InventoryManager` for deposits and withdrawals.
     * @param   _subnetSymbol  Dexalot L1 (subnet) symbol of the token.
     * @param   _xfer          XFER struct whose `symbol` field holds the chain-tagged `symbolId`.
     * @param   _from          Trader/sender address passed to `InventoryManager`.
     */
    function _updateInventoryBySource(bytes32 _subnetSymbol, IPortfolio.XFER memory _xfer, address _from) private {
        XferShort memory xferShort = XferShort(_subnetSymbol, _xfer.symbol, _xfer.quantity, _from);
        if (_xfer.transaction == IPortfolio.Tx.WITHDRAW) {
            inventoryManager.decrement(xferShort);
            return;
        }
        if (_xfer.transaction == IPortfolio.Tx.DEPOSIT) {
            inventoryManager.increment(xferShort);
        }
    }

    /**
     * @notice  Processes an inbound cross-chain deposit message delivered by an authorized bridge provider on Dexalot L1.
     * @dev     Only callable by BRIDGE_PROVIDER_ROLE. Maps the host symbol to `(subnetSymbol, symbolId)`, increments
     *          inventory for the source chain, and forwards the normalized `XFER` to `PortfolioSub`.
     * @param   _bridge                  Bridge provider delivering the message.
     * @param   _srcChainListOrgChainId  Source Chainlist.org chain ID.
     * @param   _payload                 Raw byte-packed payload from the bridge.
     */
    function processPayload(
        BridgeProvider _bridge,
        uint32 _srcChainListOrgChainId,
        bytes calldata _payload
    ) external override onlyRole(BRIDGE_PROVIDER_ROLE) {
        (IPortfolio.XFER memory xfer, ) = _processPayloadShared(_bridge, _srcChainListOrgChainId, _payload);
        bytes32 subnetSymbol;
        // overwrite the xfer.symbol with the sourceSymbol + chainId
        (subnetSymbol, xfer.symbol) = _getSymbolMappings(_srcChainListOrgChainId, xfer.symbol);
        // Update the totals by symbolId for multichain inventory management.
        // Add xfer.quantity to the totals by SymbolId. It will be used to see how much the user
        // can withdraw from the target chain.
        // xfer.trader = dexalot l1 to address for deposits
        _updateInventoryBySource(subnetSymbol, xfer, UtilsLibrary.bytes32ToAddress(xfer.trader));
        // After the inventory is updated, process the XFer with the Dexalot L1(subnet) symbol that Portfolio needs
        xfer.symbol = subnetSymbol;

        portfolio.processXFerPayload(xfer);
    }

    /**
     * @notice  Sets the `DelayedTransfers` contract address.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _delayedTransfers  Address of the `IDelayedTransfers` contract.
     */
    function setDelayedTransfer(address _delayedTransfers) external onlyRole(DEFAULT_ADMIN_ROLE) {
        delayedTransfers = IDelayedTransfers(_delayedTransfers);
    }

    /**
     * @notice  Executes a matured delayed withdrawal after its delay period has elapsed.
     * @dev     Only callable by BRIDGE_ADMIN_ROLE. Sends the queued transfer over `defaultBridgeProvider`.
     * @param   _id  Unique transfer identifier in `DelayedTransfers`.
     */
    function executeDelayedTransfer(bytes32 _id) external override nonReentrant onlyRole(BRIDGE_ADMIN_ROLE) {
        (IPortfolio.XFER memory xfer, uint32 dstChainListOrgChainId) = delayedTransfers.executeDelayedTransfer(_id);
        _sendXChainMessage(dstChainListOrgChainId, defaultBridgeProvider, xfer, address(0));
    }

    /**
     * @notice  Sets the `InventoryManager` contract address.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _inventoryManager  Address of the `IInventoryManager` contract.
     */
    function setInventoryManager(address _inventoryManager) external onlyRole(DEFAULT_ADMIN_ROLE) {
        inventoryManager = IInventoryManager(_inventoryManager);
    }

    /**
     * @notice  Sets the bridge fee discount multiplier (in bps of `TENK`) for a bridge provider.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Reverts if `_multiplier > TENK`. A value of 0 defaults to `TENK` (100%).
     * @param   _bridge      Bridge provider enum value.
     * @param   _multiplier  Fee multiplier in basis points (`0` or `TENK` = full base fee).
     */
    function setBridgeFeeMultipler(BridgeProvider _bridge, uint256 _multiplier) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_multiplier > TENK) {
            revert PortfolioErrors.InvalidMultiplier();
        }
        bridgeFeeMultipler[_bridge] = _multiplier;
    }

    /**
     * @notice  Sets the maximum bridge fee cap multiplier (in multiples of base `bridgeFee`) per token and destination.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Reverts if array lengths differ.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _tokens                  Array of Dexalot L1 (subnet) token symbols.
     * @param   _maxBridgeFeeCaps        Array of maximum cap multipliers applied to each token's base `bridgeFee`.
     */
    function setMaxBridgeFeeCaps(
        uint32 _dstChainListOrgChainId,
        bytes32[] calldata _tokens,
        uint16[] calldata _maxBridgeFeeCaps
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_tokens.length != _maxBridgeFeeCaps.length) {
            revert DexalotErrors.ArrayLengthMismatch();
        }
        for (uint256 i = 0; i < _tokens.length; ++i) {
            tokenInfoMapBySymbolChainId[_tokens[i]][_dstChainListOrgChainId].maxBridgeFeeCap = _maxBridgeFeeCaps[i];
        }
        emit MaxBridgeFeeCapUpdated(_dstChainListOrgChainId, _tokens, _maxBridgeFeeCaps);
    }

    /**
     * @notice  Truncates the net withdrawal amount (excluding `_bridgeFee`) to the destination host chain's decimals.
     * @dev     Returns 0 if `_bridgeFee > _quantity`.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _subnetSymbol            Dexalot L1 (subnet) symbol of the token.
     * @param   _quantity                Gross withdrawal quantity in L1 decimals.
     * @param   _bridgeFee               Bridge fee to preserve untrimmed in L1 decimals.
     * @return  uint256                  Truncated gross quantity (`truncatedNet + _bridgeFee`).
     */
    function truncateQuantity(
        uint32 _dstChainListOrgChainId,
        bytes32 _subnetSymbol,
        uint256 _quantity,
        uint256 _bridgeFee
    ) external view override returns (uint256) {
        if (_bridgeFee > _quantity) {
            return 0;
        }
        bytes32 symbolId = tokenInfoMapBySymbolChainId[_subnetSymbol][_dstChainListOrgChainId].symbolId;
        return
            UtilsLibrary.truncateQuantity(
                _quantity - _bridgeFee,
                tokenDetailsMapById[symbolId].l1Decimals,
                tokenDetailsMapById[symbolId].decimals
            ) + _bridgeFee;
    }

    /**
     * @notice  Calculates the total withdrawal bridge fee (base gas fee + inventory fee + option surcharges, capped at `maxBridgeFee`).
     * @dev     Denominated in the withdrawn token's L1 decimals. Returns 0 for bridges other than LZ and ICM.
     * @param   _bridge                  Bridge provider to quote.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _symbol                  Dexalot L1 (subnet) symbol of the token.
     * @param   _quantity                Withdrawal quantity in L1 decimals.
     * @param   _sender                  Address initiating the withdrawal.
     * @param   _options                 Bitmask of custom withdrawal options (`IPortfolio.Options`).
     * @return  bridgeFee                Total withdrawal bridge fee in `_symbol`.
     */
    function getBridgeFee(
        BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes32 _symbol,
        uint256 _quantity,
        address _sender,
        bytes1 _options
    ) public view override returns (uint256 bridgeFee) {
        XferShort memory withdrawal = XferShort(_symbol, bytes32(0), _quantity, _sender);
        bridgeFee = _calcBridgeFee(withdrawal, _bridge, _dstChainListOrgChainId, 0, _options);
    }

    /**
     * @notice  Internal helper that computes the total withdrawal bridge fee for a given bridge, destination, and options.
     * @dev     Combines discounted base bridge fee, `InventoryManager` fee (computed if `_inventoryFee == 0`),
     *          and per-bit option surcharges, clamped to `tokenInfo.bridgeFee * tokenInfo.maxBridgeFeeCap`.
     * @param   _withdrawal              `XferShort` withdrawal details struct.
     * @param   _bridge                  Bridge provider to quote.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _inventoryFee            Precomputed inventory fee, or 0 to query `inventoryManager.calculateWithdrawalFee`.
     * @param   _options                 Bitmask of custom withdrawal options (`IPortfolio.Options`).
     * @return  uint256                  Total calculated withdrawal bridge fee.
     */
    function _calcBridgeFee(
        XferShort memory _withdrawal,
        BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        uint256 _inventoryFee,
        bytes1 _options
    ) internal view returns (uint256) {
        if (_bridge != BridgeProvider.LZ && _bridge != BridgeProvider.ICM) {
            return 0;
        }
        uint256 multiplier = bridgeFeeMultipler[_bridge];
        if (multiplier == 0) {
            multiplier = TENK;
        }
        TokenDestinationInfo memory tokenInfo = tokenInfoMapBySymbolChainId[_withdrawal.symbol][
            _dstChainListOrgChainId
        ];
        if (tokenInfo.symbolId == bytes32(0)) {
            revert DexalotErrors.TokenNotSupported();
        }
        if (_withdrawal.symbolId != tokenInfo.symbolId) {
            _withdrawal.symbolId = tokenInfo.symbolId;
        }
        uint256 bridgeFee = (tokenInfo.bridgeFee * multiplier) / TENK;

        uint256 inventoryFee = _inventoryFee == 0
            ? inventoryManager.calculateWithdrawalFee(_withdrawal)
            : _inventoryFee;
        uint256 optionSurcharge = 0;
        uint256 options = uint256(uint8(_options));
        uint256 bitIndex = 0;

        while (options != 0) {
            if (options & 1 != 0) {
                optionSurcharge += (bridgeFee * optionsGasCost[bitIndex]) / TENK;
            }
            options >>= 1;
            bitIndex++;
        }
        bridgeFee += inventoryFee + optionSurcharge;

        uint256 maxBridgeFee = tokenInfo.bridgeFee * tokenInfo.maxBridgeFeeCap;
        return bridgeFee >= maxBridgeFee ? maxBridgeFee : bridgeFee;
    }
}
