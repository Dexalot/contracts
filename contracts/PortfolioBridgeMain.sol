// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.25;

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlEnumerableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/structs/EnumerableMapUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/ERC20/IERC20Upgradeable.sol";

import "./interfaces/IPortfolio.sol";
import "./interfaces/IPortfolioBridge.sol";
import "./interfaces/IBridgeProvider.sol";
import "./interfaces/IMainnetRFQ.sol";
import "./library/UtilsLibrary.sol";
import "./library/DexalotErrors.sol";
import "./library/PortfolioBridgeErrors.sol";

/**
 * @title   PortfolioBridgeMain
 * @notice  Bridge aggregator and message relayer for host/mainnet chains using multiple bridge providers
 *          (currently ICM and LayerZero). Does not custody user funds; holds native gas tokens to pay
 *          3rd-party bridge delivery fees when users are not configured to pay fees directly.
 * @dev     Default bridge provider is ICM within the Avalanche ecosystem and LayerZero for external chains,
 *          and cannot be disabled. PortfolioBridgeSub and PortfolioSub are Dexalot L1 contracts, whereas
 *          PortfolioBridgeMain can be deployed on any supported EVM chain.
 *          Flows:
 *          - DEPOSITS: PortfolioMain => PortfolioBridgeMain => BridgeProvider => PortfolioBridgeSub => PortfolioSub
 *          - WITHDRAWALS: PortfolioSub => PortfolioBridgeSub => BridgeProvider => PortfolioBridgeMain => PortfolioMain
 *          - CROSS-CHAIN SWAPS (CCTRADE): MainnetRFQ(Src) => PortfolioBridgeMain(Src) => BridgeProvider => PortfolioBridgeMain(Dst) => MainnetRFQ(Dst)
 *          PortfolioBridgeMain always sends the ERC20 symbol native to its own network and expects the same back
 *          (e.g. USDt on Avalanche C-Chain, USDT on Arbitrum).
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2022 Dexalot.

contract PortfolioBridgeMain is
    Initializable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    AccessControlEnumerableUpgradeable,
    IPortfolioBridge
{
    using EnumerableMapUpgradeable for EnumerableMapUpgradeable.UintToUintMap;

    IPortfolio internal portfolio;
    IMainnetRFQ internal mainnetRfq; // redundant
    // Maps supported bridge providers to their contract implementations
    mapping(BridgeProvider => IBridgeProvider) public enabledBridges;
    // chainListOrgChainId => bridge type => bool mapping to control user pays fee for each destination and bridge
    mapping(uint32 => mapping(BridgeProvider => bool)) public userPaysFee;

    BridgeProvider internal defaultBridgeProvider; // ICM for avalanche eco, Layer0 for other chains
    uint32 internal defaultChainId; // c-chain for Dexalot L1, Dexalot L1 for other chains

    uint8 private constant XCHAIN_XFER_MESSAGE_VERSION = 3;

    // Controls actions that can be executed on the contract. PortfolioM or MainnetRFQ are the current users.
    bytes32 public constant BRIDGE_USER_ROLE = keccak256("BRIDGE_USER_ROLE");
    // Controls setting of bridge fees and executing delayed transfers.
    bytes32 public constant BRIDGE_ADMIN_ROLE = keccak256("BRIDGE_ADMIN_ROLE");
    // Allows access to processPayload for bridge providers e.g. LayerZero, ICM.
    bytes32 public constant BRIDGE_PROVIDER_ROLE = keccak256("BRIDGE_PROVIDER_ROLE");

    uint32 private constant SOL_CHAIN_ID = 0x534f4c;
    // Symbol => chainListOrgChainId ==> address mapping to control xchain swaps allowed symbols for each destination
    // stores spl token mint address for sending messages to solana
    // OR
    // srcAddress => chainListOrgChainId => dstAddress (bytes32) used to handle cctrades for RFQ contracts not deployed
    // with Create3 (i.e. older versions of RFQ contracts), can safely use mapping as bytes20(address) does not clash
    // with bytes32(symbol), if result = bytes32(0) then can assume the message is create 3 deployed so at same address
    // safe assumption as invalid CCTRADEs routes will not be signed by off-chain component
    mapping(bytes32 => mapping(uint32 => bytes32)) public xChainAllowedDestinations;

    uint64 public outNonce;
    // chainId => bridgeProviders bitmap (3 storage slots)
    EnumerableMapUpgradeable.UintToUintMap internal supportedChains;
    uint256 public gasAirdrop;
    // chainId => symbol mapping to control supported native tokens for each destination
    mapping(uint32 => bytes32) public supportedChainNative;

    // storage gap for upgradeability
    uint256[48] __gap;
    event RoleUpdated(string indexed name, string actionName, bytes32 updatedRole, address updatedAddress);
    event DefaultChainIdUpdated(uint32 destinationChainId);
    event UserPaysFeeForDestinationUpdated(BridgeProvider bridge, uint32 destinationChainId, bool userPaysFee);
    event GasAirdropFailed(address indexed recipient, uint256 amount);

    /**
     * @notice  Returns the contract version.
     * @return  bytes32 Semantic version encoded as bytes32 ("5.0.0").
     */
    // solhint-disable-next-line func-name-mixedcase
    function VERSION() public pure virtual override returns (bytes32) {
        return bytes32("5.0.0");
    }

    /**
     * @notice  Initializes the upgradeable PortfolioBridgeMain contract.
     * @dev     Grants DEFAULT_ADMIN_ROLE to `_owner` and BRIDGE_PROVIDER_ROLE to `_defaultBridgeProviderAddress`,
     *          and registers `_defaultBridgeProvider` as the default enabled bridge.
     * @param   _defaultBridgeProvider         Default bridge provider enum value.
     * @param   _defaultBridgeProviderAddress  Address of the default bridge provider implementation contract.
     * @param   _owner                         Initial admin address granted DEFAULT_ADMIN_ROLE.
     */
    function initialize(
        BridgeProvider _defaultBridgeProvider,
        address _defaultBridgeProviderAddress,
        address _owner
    ) external initializer {
        __Pausable_init();
        __AccessControl_init();
        __ReentrancyGuard_init();
        _setupRole(DEFAULT_ADMIN_ROLE, _owner);

        defaultBridgeProvider = _defaultBridgeProvider;
        enabledBridges[_defaultBridgeProvider] = IBridgeProvider(_defaultBridgeProviderAddress);
        _setupRole(BRIDGE_PROVIDER_ROLE, _defaultBridgeProviderAddress);
    }

    /**
     * @notice  Pauses bridge message sending operations.
     * @dev     Only callable by an account with BRIDGE_USER_ROLE (e.g. PortfolioMain or MainnetRFQ).
     */
    function pause() external onlyRole(BRIDGE_USER_ROLE) {
        _pause();
    }

    /**
     * @notice  Unpauses bridge message sending operations.
     * @dev     Only callable by an account with BRIDGE_USER_ROLE (e.g. PortfolioMain or MainnetRFQ).
     */
    function unpause() external onlyRole(BRIDGE_USER_ROLE) {
        _unpause();
    }

    /**
     * @notice  Enables or disables a bridge provider implementation.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. The default bridge cannot be disabled and can only be
     *          updated to a new non-zero implementation address while the contract is paused.
     * @param   _bridge          Bridge provider type to enable or disable.
     * @param   _bridgeProvider  Address of the bridge provider contract, or address(0) to disable.
     */
    function enableBridgeProvider(
        BridgeProvider _bridge,
        address _bridgeProvider
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!(_bridge != defaultBridgeProvider || (paused() && _bridgeProvider != address(0)))) {
            revert PortfolioBridgeErrors.DefaultBridgeCannotBeDisabled();
        }
        if (_bridgeProvider != address(0)) {
            grantRole(BRIDGE_PROVIDER_ROLE, _bridgeProvider);
        }
        enabledBridges[_bridge] = IBridgeProvider(_bridgeProvider);
    }

    /**
     * @notice  Revokes BRIDGE_PROVIDER_ROLE from a previously disabled or replaced bridge provider contract.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Reverts if `_bridgeProvider` is still active in `enabledBridges`.
     * @param   _bridge          Bridge provider type being removed.
     * @param   _bridgeProvider  Address of the old bridge provider contract.
     */
    function removeBridgeProvider(
        BridgeProvider _bridge,
        address _bridgeProvider
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(enabledBridges[_bridge]) == _bridgeProvider) {
            revert PortfolioBridgeErrors.BridgeProviderStillActive();
        }
        revokeRole(BRIDGE_PROVIDER_ROLE, _bridgeProvider);
    }

    /**
     * @notice  Checks whether a bridge provider is currently enabled.
     * @param   _bridge  Bridge provider type to query.
     * @return  bool     True if the bridge has a non-zero implementation address, false otherwise.
     */
    function isBridgeProviderEnabled(BridgeProvider _bridge) external view override returns (bool) {
        return address(enabledBridges[_bridge]) != address(0);
    }

    /**
     * @notice  Returns the default bridge provider.
     * @return  BridgeProvider The default bridge provider enum value.
     */
    function getDefaultBridgeProvider() external view override returns (BridgeProvider) {
        return defaultBridgeProvider;
    }

    /**
     * @notice  Updates the default bridge provider.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. The new `_bridge` must already be enabled and differ
     *          from the current `defaultBridgeProvider`.
     * @param   _bridge  New default bridge provider type.
     */
    function setDefaultBridgeProvider(BridgeProvider _bridge) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_bridge == defaultBridgeProvider || address(enabledBridges[_bridge]) == address(0)) {
            revert PortfolioBridgeErrors.DefaultBridgeCannotBeDisabled();
        }
        defaultBridgeProvider = _bridge;
    }

    /**
     * @notice  Returns the default destination Chainlist.org chain ID.
     * @return  chainListOrgChainId  Default destination chain ID.
     */
    function getDefaultDestinationChain() external view returns (uint32 chainListOrgChainId) {
        chainListOrgChainId = defaultChainId;
    }

    /**
     * @notice  Configures the destination token or remote RFQ address mapping for cross-chain swaps.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Maps `(symbol, dstChainId) => splMintAddress` for Solana
     *          or `(srcRfqAddress, dstChainId) => dstRfqAddress` for non-CREATE3 EVM RFQ deployments.
     * @param   _symbol               Token symbol or bytes32-encoded source RFQ address.
     * @param   _chainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _tokenAddress         Destination token/RFQ address as bytes32, or bytes32(0) to disable.
     */
    function enableXChainSwapDestination(
        bytes32 _symbol,
        uint32 _chainListOrgChainId,
        bytes32 _tokenAddress
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        xChainAllowedDestinations[_symbol][_chainListOrgChainId] = _tokenAddress;
    }

    /**
     * @notice  Configures the supported native gas token symbol for a destination chain in cross-chain swaps.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _chainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _symbol               Native token symbol on the destination chain (or bytes32(0) to clear).
     */
    function enableSupportedNative(uint32 _chainListOrgChainId, bytes32 _symbol) external onlyRole(DEFAULT_ADMIN_ROLE) {
        supportedChainNative[_chainListOrgChainId] = _symbol;
    }

    /**
     * @notice  Sets the trusted remote contract address and fee-payer setting for a bridge and destination chain.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Updates `userPaysFee`, `supportedChains` bitmap, and forwards
     *          the remote configuration to the underlying `IBridgeProvider`.
     * @param   _bridge                     Bridge provider type.
     * @param   _chainListOrgChainId        Remote Chainlist.org chain ID.
     * @param   _dstChainIdBridgeAssigned   Bridge-specific destination chain identifier.
     * @param   _remoteAddress              Trusted remote contract address on the destination chain (bytes32).
     * @param   _userPaysFee                True if the user must pay the bridge fee at source, false if Dexalot subsidizes it.
     */
    function setTrustedRemoteAddress(
        BridgeProvider _bridge,
        uint32 _chainListOrgChainId,
        bytes32 _dstChainIdBridgeAssigned,
        bytes32 _remoteAddress,
        bool _userPaysFee
    ) external virtual onlyRole(DEFAULT_ADMIN_ROLE) {
        IBridgeProvider bridgeContract = enabledBridges[_bridge];
        if (address(bridgeContract) == address(0)) {
            revert PortfolioBridgeErrors.BridgeNotEnabled();
        }
        userPaysFee[_chainListOrgChainId][_bridge] = _userPaysFee;
        (, uint256 currentBridges) = supportedChains.tryGet(_chainListOrgChainId);
        uint256 newBridges = currentBridges | (1 << uint8(_bridge));
        if (currentBridges != newBridges) {
            supportedChains.set(_chainListOrgChainId, newBridges);
        }
        bridgeContract.setRemoteChain(_chainListOrgChainId, _dstChainIdBridgeAssigned, _remoteAddress);
    }

    /**
     * @notice  Sets the default destination chain ID for cross-chain communication.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Reverts if `_chainListOrgChainId` is 0.
     * @param   _chainListOrgChainId  Default destination Chainlist.org chain ID.
     */
    function setDefaultDestinationChain(uint32 _chainListOrgChainId) external virtual onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_chainListOrgChainId == 0) {
            revert PortfolioBridgeErrors.InvalidDestinationChain();
        }
        defaultChainId = _chainListOrgChainId;
        emit DefaultChainIdUpdated(_chainListOrgChainId);
    }

    /**
     * @notice  Sets whether the user pays the bridge fee for a specific bridge and destination chain.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _bridge               Bridge provider type.
     * @param   _chainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _userPaysFee          True if the user pays the bridge fee, false otherwise.
     */
    function setUserPaysFeeForDestination(
        BridgeProvider _bridge,
        uint32 _chainListOrgChainId,
        bool _userPaysFee
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        userPaysFee[_chainListOrgChainId][_bridge] = _userPaysFee;
        emit UserPaysFeeForDestinationUpdated(_bridge, _chainListOrgChainId, _userPaysFee);
    }

    /**
     * @notice  Revokes a role from an account while enforcing minimum admin and bridge-user invariants.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Prevents revoking the last DEFAULT_ADMIN_ROLE or last BRIDGE_USER_ROLE.
     * @param   _role     Role identifier to revoke.
     * @param   _address  Account address to revoke the role from.
     */
    function revokeRole(
        bytes32 _role,
        address _address
    ) public override(AccessControlUpgradeable, IAccessControlUpgradeable) onlyRole(DEFAULT_ADMIN_ROLE) {
        // We need to have at least one admin in DEFAULT_ADMIN_ROLE
        if (_role == DEFAULT_ADMIN_ROLE) {
            if (getRoleMemberCount(_role) <= 1) {
                revert DexalotErrors.CannotRemoveLastAdmin();
            }
        } else if (_role == BRIDGE_USER_ROLE) {
            // Can't remove Portfolio from BRIDGE_USER_ROLE. Need to use setPortfolio
            if (getRoleMemberCount(_role) <= 1) {
                revert PortfolioBridgeErrors.CannotRemoveLastBridgeUser();
            }
        }

        super.revokeRole(_role, _address);
        emit RoleUpdated("PORTFOLIOBRIDGE", "REMOVE-ROLE", _role, _address);
    }

    /**
     * @notice  Sets the linked Portfolio contract and grants it BRIDGE_USER_ROLE.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE. Revokes BRIDGE_USER_ROLE from any previously set portfolio
     *          and invokes `_addNativeToken()`.
     * @param   _portfolio  Address of the Portfolio contract.
     */
    function setPortfolio(address _portfolio) external onlyRole(DEFAULT_ADMIN_ROLE) {
        // Can't have multiple portfolio's using the same bridge
        if (hasRole(BRIDGE_USER_ROLE, address(portfolio))) super.revokeRole(BRIDGE_USER_ROLE, address(portfolio));
        portfolio = IPortfolio(_portfolio);
        grantRole(BRIDGE_USER_ROLE, _portfolio);
        _addNativeToken();
    }

    /**
     * @notice  Forwards bridge fee, gas swap ratio, and gas swap eligibility parameters to Portfolio.
     * @dev     Only callable by BRIDGE_ADMIN_ROLE.
     * @param   _symbol          Symbol of the token.
     * @param   _fee             Bridge fee to set in Portfolio.
     * @param   _gasSwapRatio    Amount of token equivalent to 1 ALOT for gas swaps.
     * @param   _usedForGasSwap  True if the token can be used for gas swaps, false otherwise.
     */
    function setBridgeParam(
        bytes32 _symbol,
        uint256 _fee,
        uint256 _gasSwapRatio,
        bool _usedForGasSwap
    ) external onlyRole(BRIDGE_ADMIN_ROLE) {
        portfolio.setBridgeParam(_symbol, _fee, _gasSwapRatio, _usedForGasSwap);
    }

    /**
     * @notice  Returns the linked Portfolio contract.
     * @return  IPortfolio  Linked Portfolio interface instance.
     */
    function getPortfolio() external view override returns (IPortfolio) {
        return portfolio;
    }

    /**
     * @notice  Returns the list of supported token symbols from the linked Portfolio.
     * @return  bytes32[]  Array of token symbols.
     */
    function getTokenList() external view virtual override returns (bytes32[] memory) {
        return portfolio.getTokenList();
    }

    /**
     * @notice  Returns the bridge fee charged by `_bridge` for sending a message to `_dstChainListOrgChainId`.
     * @dev     Fee is denominated in the current chain's native gas token. Unused parameters are kept for
     *          interface compatibility with `PortfolioBridgeSub.getBridgeFee`.
     * @param   _bridge                  Bridge provider type.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @return  bridgeFee                Bridge delivery fee in native gas token wei.
     */
    function getBridgeFee(
        BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes32,
        uint256,
        address,
        bytes1
    ) external view virtual override returns (uint256 bridgeFee) {
        IBridgeProvider bridgeProvider = enabledBridges[_bridge];
        if (address(bridgeProvider) == address(0)) {
            revert PortfolioBridgeErrors.BridgeNotEnabled();
        }
        bridgeFee = bridgeProvider.getBridgeFee(_dstChainListOrgChainId);
    }

    /**
     * @notice  Returns the Chainlist.org chain IDs configured for a given bridge provider.
     * @dev     Entries for chains not supporting `_bridge` are left as 0 in the returned fixed-length array.
     * @param   _bridge    Bridge provider type.
     * @return  chainIds   Array of supported Chainlist.org chain IDs.
     */
    function getSupportedChainIds(BridgeProvider _bridge) external view returns (uint32[] memory chainIds) {
        uint256 len = supportedChains.length();
        chainIds = new uint32[](len);
        uint256 bridgeMask = 1 << uint8(_bridge);
        for (uint256 i = 0; i < len; ) {
            (uint256 chainId256, uint256 supportedBridges) = supportedChains.at(i);
            if ((supportedBridges & bridgeMask) > 0) {
                chainIds[i] = uint32(chainId256);
            }
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice  Decodes a packed cross-chain payload into an `IPortfolio.XFER` struct and optional target RFQ address.
     * @dev     Reverts if message type is not `XChainMsgType.XFER`. Appends the 20-byte `rfqAddress` when
     *          `xfer.transaction == IPortfolio.Tx.CCTRADE`.
     * @param   _payload    ABI/byte-packed payload received from a bridge provider.
     * @return  xfer        Decoded `IPortfolio.XFER` transfer struct.
     * @return  rfqAddress  Target MainnetRFQ address for CCTRADE messages, or address(0) otherwise.
     */
    function unpackXFerMessage(
        bytes calldata _payload
    ) public pure returns (IPortfolio.XFER memory xfer, address rfqAddress) {
        // There is only a single type in the XChainMsgType enum.
        bytes32[4] memory msgData = abi.decode(_payload[:128], (bytes32[4]));
        uint256 slot0 = uint256(msgData[0]);
        // will revert if anything else other than XChainMsgType.XFER is passed
        XChainMsgType msgType = XChainMsgType(uint8(slot0));
        // only unpack normal xfer message (xferSolana handled on solana side)
        if (msgType != XChainMsgType.XFER) {
            revert PortfolioBridgeErrors.InvalidMessageType();
        }
        slot0 >>= 8;
        xfer.transaction = IPortfolio.Tx(uint8(slot0));
        slot0 >>= 8;
        xfer.nonce = uint64(slot0);
        slot0 >>= 64;
        xfer.timestamp = uint32(slot0);
        xfer.customdata = bytes18(uint144(slot0 >> 32));
        xfer.trader = msgData[1];
        xfer.symbol = msgData[2];
        xfer.quantity = uint256(msgData[3]);

        if (xfer.transaction == IPortfolio.Tx.CCTRADE) {
            // Must be exactly 148 bytes (128 + 20)
            rfqAddress = address(bytes20(_payload[128:148]));
        }
    }

    /**
     * @notice  Encodes an `IPortfolio.XFER` struct into a packed cross-chain byte payload.
     * @dev     Routes to `_packXferMessageSolana` if `_dstChainId == SOL_CHAIN_ID`. Otherwise packs:
     *          slot0: customdata (18B) | timestamp (4B) | nonce (8B) | transaction (1B) | XChainMsgType.XFER (1B)
     *          slot1: trader (32B)
     *          slot2: symbol (32B)
     *          slot3: quantity (32B)
     *          slot4: rfqAddress (20B, appended only when transaction == CCTRADE)
     * @param   _xfer        XFER transfer struct to encode.
     * @param   _dstChainId  Destination Chainlist.org chain ID.
     * @return  message      Byte-packed cross-chain payload.
     */
    function _packXferMessage(
        IPortfolio.XFER memory _xfer,
        uint32 _dstChainId
    ) private view returns (bytes memory message) {
        if (_dstChainId == SOL_CHAIN_ID) {
            return _packXferMessageSolana(_xfer);
        }
        bytes32 slot0 = bytes32(
            (uint256(uint144(_xfer.customdata)) << 112) |
                (uint256(uint32(_xfer.timestamp)) << 80) |
                (uint256(_xfer.nonce) << 16) |
                (uint256(uint8(_xfer.transaction)) << 8) |
                uint8(XChainMsgType.XFER)
        );
        bytes32 slot1 = bytes32(_xfer.trader);
        bytes32 slot2 = bytes32(_xfer.symbol);
        bytes32 slot3 = bytes32(_xfer.quantity);

        if (_xfer.transaction == IPortfolio.Tx.CCTRADE) {
            bytes32 dstAddress = xChainAllowedDestinations[UtilsLibrary.addressToBytes32(msg.sender)][_dstChainId];
            address rfqAddress;
            if (dstAddress != bytes32(0)) {
                // Only EVM <-> EVM cctrades supported for now
                rfqAddress = UtilsLibrary.bytes32ToAddress(dstAddress);
            } else {
                // Deployed via Create3 so RFQ address is at same address across all evm chains
                rfqAddress = msg.sender;
            }
            message = bytes.concat(slot0, slot1, slot2, slot3, bytes20(rfqAddress));
        } else {
            message = bytes.concat(slot0, slot1, slot2, slot3);
        }
    }

    /**
     * @notice  Encodes an `IPortfolio.XFER` struct into the compact Solana cross-chain payload format.
     * @dev     Packs:
     *          slot0: customdata (18B) | timestamp (4B) | nonce (8B) | transaction (1B) | XChainMsgType.XFER_SOLANA (1B)
     *          slot1: trader (32B)
     *          slot2: SPL token mint address (32B)
     *          slot3: quantity (8B, truncated to uint64)
     * @param   _xfer    XFER transfer struct to encode.
     * @return  message  Byte-packed Solana payload.
     */
    function _packXferMessageSolana(IPortfolio.XFER memory _xfer) private view returns (bytes memory message) {
        bytes32 slot0 = bytes32(
            (uint256(uint144(_xfer.customdata)) << 112) |
                (uint256(uint32(_xfer.timestamp)) << 80) |
                (uint256(_xfer.nonce) << 16) |
                (uint256(uint8(_xfer.transaction)) << 8) |
                uint8(XChainMsgType.XFER_SOLANA)
        );
        bytes32 slot1 = bytes32(_xfer.trader);
        bytes32 tokenAddress = xChainAllowedDestinations[_xfer.symbol][SOL_CHAIN_ID];
        if (tokenAddress == bytes32(0) && supportedChainNative[SOL_CHAIN_ID] != _xfer.symbol) {
            revert PortfolioBridgeErrors.SolanaTokenNotSupported();
        }
        bytes32 slot2 = bytes32(tokenAddress);
        bytes8 slot3 = bytes8(uint64(_xfer.quantity));
        message = bytes.concat(slot0, slot1, slot2, slot3);
    }

    /**
     * @notice  Validates and dispatches an outgoing cross-chain XFER message via the specified bridge.
     * @dev     Only callable by BRIDGE_USER_ROLE when not paused. Validates symbol allowlisting for CCTRADE.
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _bridge                  Bridge provider type to send through.
     * @param   _xfer                    XFER message struct to send.
     * @param   _userFeePayer            Address paying/receiving refunds for the bridge fee, or address(0) if contract-paid.
     */
    function sendXChainMessage(
        uint32 _dstChainListOrgChainId,
        BridgeProvider _bridge,
        IPortfolio.XFER memory _xfer,
        address _userFeePayer
    ) external payable virtual override nonReentrant whenNotPaused onlyRole(BRIDGE_USER_ROLE) {
        // Validate for Cross Chain Trade
        if (_xfer.transaction == IPortfolio.Tx.CCTRADE) {
            // Symbol allowed at destination
            if (
                xChainAllowedDestinations[_xfer.symbol][_dstChainListOrgChainId] == bytes32(0) &&
                supportedChainNative[_dstChainListOrgChainId] != _xfer.symbol
            ) {
                revert PortfolioBridgeErrors.CrossChainSymbolNotSupported();
            }
        }
        // No need to validate the symbol for DEPOSIT/ WITHDRAWALS again as it is being sent by the Portfolio
        _sendXChainMessage(_dstChainListOrgChainId, _bridge, _xfer, _userFeePayer);
    }

    /**
     * @notice  Assigns an outbound nonce, packs the payload, settles bridge fees, and invokes `bridgeContract.sendMessage`.
     * @dev     Refunds overpaid `msg.value` to `_userFeePayer` (except LayerZero, which handles refunds internally)
     *          or refunds all `msg.value` when `userPaysFee` is false and pays from contract balance.
     *          When sending from L1 to mainnet, the native fee is taken from the user in PortfolioSub and then
     *          the fee is paid by PortfolioBridgeSub in ALOT terms
     *          using _userFeePayer == address(0) for L1->Mainnet flow specifically
     * @param   _dstChainListOrgChainId  Destination Chainlist.org chain ID.
     * @param   _bridge                  Bridge provider type to send through.
     * @param   _xfer                    XFER message struct to send.
     * @param   _userFeePayer            Address of the user fee payer, or address(0) when subsidized by the bridge contract.
     */
    function _sendXChainMessage(
        uint32 _dstChainListOrgChainId,
        BridgeProvider _bridge,
        IPortfolio.XFER memory _xfer,
        address _userFeePayer
    ) internal virtual {
        IBridgeProvider bridgeContract = enabledBridges[_bridge];
        if (address(bridgeContract) == address(0)) {
            revert PortfolioBridgeErrors.BridgeNotEnabled();
        }
        if (_xfer.nonce == 0) {
            outNonce += 1;
            _xfer.nonce = outNonce;
        }
        bytes memory _payload = _packXferMessage(_xfer, _dstChainListOrgChainId);
        bool isUserFeePayer = userPaysFee[_dstChainListOrgChainId][_bridge];
        IBridgeProvider.CrossChainMessageType msgType = _getCrossChainMessageType(_xfer.transaction);
        uint256 fee = bridgeContract.getBridgeFee(_dstChainListOrgChainId, msgType);
        // Mainnet to L1. User always pays in msg.value
        if (isUserFeePayer) {
            if (_userFeePayer == address(0)) {
                revert PortfolioBridgeErrors.UserFeePayerRequired();
            }
            if (msg.value < fee) {
                revert PortfolioBridgeErrors.InsufficientMessageFee();
            }
            uint256 feeOverpay = msg.value - fee;
            // LZ handles refund within bridgeApp
            if (_bridge != BridgeProvider.LZ && feeOverpay > 0) {
                UtilsLibrary.sendNative(_userFeePayer, feeOverpay, UtilsLibrary.NativeTransferError.FEE_REFUND_FAILED);
            }
        } else {
            // L1 to Mainnet msg.value is expected to be 0 because the fee already been deducted from the user
            // in PortfolioSub, if if is still set, refund it
            if (_userFeePayer != address(0) && msg.value > 0) {
                UtilsLibrary.sendNative(_userFeePayer, msg.value, UtilsLibrary.NativeTransferError.FEE_REFUND_FAILED_2);
            }
            if (address(this).balance < fee) {
                revert DexalotErrors.InsufficientBalance();
            }

            _userFeePayer = address(this);
        }
        // If the bridge is ICM, funds remain in PortfolioBridge contract
        if (_bridge == BridgeProvider.ICM) {
            fee = 0;
        }
        bridgeContract.sendMessage{value: fee}(_dstChainListOrgChainId, _payload, msgType, _userFeePayer);
        emit XChainXFerMessage(
            XCHAIN_XFER_MESSAGE_VERSION,
            _bridge,
            Direction.SENT,
            _dstChainListOrgChainId,
            fee,
            _xfer
        );
    }

    /**
     * @notice  Unpacks an inbound cross-chain payload, stamps `block.timestamp`, and emits `XChainXFerMessage`.
     * @param   _bridge                  Bridge provider from which the payload was received.
     * @param   _srcChainListOrgChainId  Source Chainlist.org chain ID.
     * @param   _payload                 Raw byte-packed payload from the bridge.
     * @return  xfer                     Decoded `IPortfolio.XFER` struct with `timestamp` set to `block.timestamp`.
     * @return  rfqAddress               Target MainnetRFQ address if `xfer.transaction == CCTRADE`, else address(0).
     */
    function _processPayloadShared(
        BridgeProvider _bridge,
        uint32 _srcChainListOrgChainId,
        bytes calldata _payload
    ) internal returns (IPortfolio.XFER memory xfer, address rfqAddress) {
        (xfer, rfqAddress) = unpackXFerMessage(_payload);
        xfer.timestamp = block.timestamp; // log receival/process timestamp
        emit XChainXFerMessage(
            XCHAIN_XFER_MESSAGE_VERSION,
            _bridge,
            Direction.RECEIVED,
            _srcChainListOrgChainId,
            0,
            xfer
        );
    }

    /**
     * @notice  Maps an `IPortfolio.Tx` enum value to its corresponding `IBridgeProvider.CrossChainMessageType`.
     * @dev     Reverts with `InvalidTransactionType` for unsupported transaction types.
     * @param   _transaction  Portfolio transaction type (`CCTRADE`, `DEPOSIT`, or `WITHDRAW`).
     * @return  IBridgeProvider.CrossChainMessageType Corresponding bridge message type.
     */
    function _getCrossChainMessageType(
        IPortfolio.Tx _transaction
    ) private pure returns (IBridgeProvider.CrossChainMessageType) {
        if (_transaction == IPortfolio.Tx.CCTRADE) {
            return IBridgeProvider.CrossChainMessageType.CCTRADE;
        }
        if (_transaction == IPortfolio.Tx.DEPOSIT) {
            return IBridgeProvider.CrossChainMessageType.DEPOSIT;
        }
        if (_transaction == IPortfolio.Tx.WITHDRAW) {
            return IBridgeProvider.CrossChainMessageType.WITHDRAW;
        }
        revert PortfolioBridgeErrors.InvalidTransactionType();
    }

    /**
     * @notice  Processes an inbound cross-chain message delivered by an authorized bridge provider on the host chain.
     * @dev     Only callable by BRIDGE_PROVIDER_ROLE. Deliberately not gated by `whenNotPaused` so in-flight
     *          messages can settle while paused. Routes CCTRADE to `IMainnetRFQ` and DEPOSIT/WITHDRAW to `IPortfolio`,
     *          then attempts a best-effort native gas airdrop if requested.
     * @param   _bridge                  Bridge provider delivering the message.
     * @param   _srcChainListOrgChainId  Source Chainlist.org chain ID.
     * @param   _payload                 Raw byte-packed payload from the bridge.
     */
    function processPayload(
        BridgeProvider _bridge,
        uint32 _srcChainListOrgChainId,
        bytes calldata _payload
    ) external virtual onlyRole(BRIDGE_PROVIDER_ROLE) {
        (IPortfolio.XFER memory xfer, address rfqAddress) = _processPayloadShared(
            _bridge,
            _srcChainListOrgChainId,
            _payload
        );
        // check the validity of the symbol
        IPortfolio.TokenDetails memory details = portfolio.getTokenDetails(xfer.symbol);
        if (details.symbol == bytes32(0)) {
            revert DexalotErrors.TokenNotSupported();
        }
        xfer.transaction == IPortfolio.Tx.CCTRADE
            ? IMainnetRFQ(payable(rfqAddress)).processXFerPayload(xfer)
            : portfolio.processXFerPayload(xfer);
        _processGasAirdrop(xfer.customdata[0], xfer.trader);
    }

    /**
     * @notice  Sends a best-effort, gas-capped native token airdrop to the recipient if `Options.GASAIRDROP` is set.
     * @dev     Uses a 20,000 gas stipend and emits `GasAirdropFailed` instead of reverting if the transfer fails.
     *
     *          DESIGN CHOICE (Best-Effort Gas Airdrop):
     *          - Native gas airdrops are strictly best-effort and intentionally skipped (emitting `GasAirdropFailed`)
     *            when `gasleft() < 60_000` or if the recipient call reverts/runs out of gas under the 20,000 stipend.
     *          - Prevents a tight relayer gas budget, gas-griefing fallback, or reverting smart-contract receiver
     *            from rolling back an already-settled cross-chain withdrawal or `CCTRADE`.
     * @param   options  First byte of `xfer.customdata` encoding option flags.
     * @param   trader   Bytes32-encoded recipient address.
     */
    function _processGasAirdrop(bytes1 options, bytes32 trader) internal {
        if (options == 0) return;
        uint256 airdrop = gasAirdrop;
        if (airdrop != 0 && UtilsLibrary.isOptionSet(options, uint8(IPortfolio.Options.GASAIRDROP))) {
            address recipient = UtilsLibrary.bytes32ToAddress(trader);
            // Ensure caller has enough gas for cold/new-account CALL base cost (36.6k) + 20k stipend + event headroom
            if (gasleft() < 60000) {
                emit GasAirdropFailed(recipient, airdrop);
                return;
            }
            // Best-effort, gas-capped airdrop; do not revert on failure
            // 20k gas stipend is sufficient for EOA or simple receiver logic
            // solhint-disable-next-line avoid-low-level-calls
            (bool success, ) = recipient.call{value: airdrop, gas: 20000}("");
            if (!success) {
                emit GasAirdropFailed(recipient, airdrop);
            }
        }
    }
    /**
     * @notice  Sets the native gas amount sent to recipients when `Options.GASAIRDROP` is enabled.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     * @param   _gasAirdrop  Native gas airdrop amount in wei.
     */
    function setGasAirdrop(uint256 _gasAirdrop) external onlyRole(DEFAULT_ADMIN_ROLE) {
        gasAirdrop = _gasAirdrop;
    }

    /**
     * @notice  Withdraws the entire native gas token balance of this contract to `msg.sender`.
     * @dev     Only callable by DEFAULT_ADMIN_ROLE.
     */
    function refundNative() external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
        UtilsLibrary.sendNative(
            msg.sender,
            address(this).balance,
            UtilsLibrary.NativeTransferError.NATIVE_REFUND_FAILED
        );
    }

    /**
     * @notice  Hook called during `setPortfolio` to register the chain's native token if required by subclasses.
     * @dev     No-op in `PortfolioBridgeMain`; overridden in `PortfolioBridgeSub` to add the subnet native token.
     */
    function _addNativeToken() internal virtual {}

    // solhint-enable no-empty-blocks

    // solhint-disable-next-line no-empty-blocks
    receive() external payable {}

    // we revert transaction if a non-existing function is called
    fallback() external payable {
        revert DexalotErrors.UnknownFunction();
    }
}
