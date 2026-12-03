// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.30;

import "@openzeppelin-upgradeable-v5/access/AccessControlUpgradeable.sol";

import "./interfaces/IPortfolioSub.sol";
import "./interfaces/IPortfolioBridge.sol";
import "./library/UtilsLibrary.sol";

/**
 * @title Holds the buyback share of protocol fees and converts it to ALOT
 * @notice Receives whatever the FeeCollector does not route to the treasury. A bot converts the basket
 * into ALOT on TradePairs at its own pace, so unsold inventory is simply buyback inventory not yet
 * converted and there is no separate reserve.
 * @dev Conversion uses the same whitelisted function dispatch as the OmniVaults so the existing bot
 * tooling works unchanged. The dispatcher authorises a selector, never its arguments, so any selector
 * that can move value out must never be whitelisted. Value is intended to leave only via burnAlot and
 * sendRewards.burnAlot is a fixed withdrawal to the AlotBurner on the destination chain, where the ALOT
 * is destroyed. sendRewards is a fixed transfer to the IncentiveDistributor contract.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2026 Dexalot.

contract BuybackVault is AccessControlUpgradeable {
    // version
    bytes32 public constant VERSION = bytes32("1.0.2");

    // Places and cancels orders to convert tokens to ALOT
    bytes32 public constant CONVERTER_ROLE = keccak256("CONVERTER_ROLE");
    // Decides how much to retire and how much to pay out as rewards
    bytes32 public constant TREASURER_ROLE = keccak256("TREASURER_ROLE");

    bytes32 private constant ALOT = bytes32("ALOT");
    IPortfolioBridge.BridgeProvider private constant BURN_BRIDGE = IPortfolioBridge.BridgeProvider.LZ;

    // Burn route, fixed at deployment. Re-pointing it needs a new implementation rather than a setter
    // call. Deploy AlotBurner first.
    address public immutable burner;
    uint32 public immutable burnChainId;

    IPortfolioSub public portfolio;
    address public incentiveDistributor; // address(0) disables the rewards leg

    // bytes4 function signature => target contract, address(0) means not whitelisted
    mapping(bytes4 => address) public whitelistedFunctions;
    // Contracts the dispatcher is allowed to forward to
    mapping(address => bool) public trustedContracts;

    event WhitelistedFunctionUpdate(bytes4 indexed funcSignature, address indexed target);
    event TrustedContractUpdate(address indexed target, bool trusted);
    event AddressSet(string indexed name, string actionName, address oldAddress, address newAddress);

    /**
     * @notice  Emitted when ALOT is sent to the burner
     * @dev     Burned on the destination chain c-chain
     * @param   amount  ALOT sent
     */
    event BurnCommitted(uint256 amount);

    /**
     * @notice  Emitted when the rewards leg is paid
     * @param   symbol  Symbol paid out
     * @param   amount  Amount sent
     */
    event RewardsPaid(bytes32 indexed symbol, uint256 amount);

    /**
     * @param   _burner  AlotBurner address on the destination chain
     * @param   _burnChainId  Destination chain id in chainListOrg terms, 43114 for Avalanche C-Chain
     */
    /// @custom:oz-upgrades-unsafe-allow constructor state-variable-immutable
    constructor(address _burner, uint32 _burnChainId) {
        require(_burner != address(0), "BV-ZADDR-01");
        require(_burnChainId != 0, "BV-ZCID-01");
        burner = _burner;
        burnChainId = _burnChainId;
        _disableInitializers();
    }

    /**
     * @notice  Initializer
     * @param   _portfolio  PortfolioSub address
     * @param   _incentiveDistributor  Address receiving the rewards leg
     * @param   _admin  Address with admin privileges
     */
    function initialize(address _portfolio, address _incentiveDistributor, address _admin) external initializer {
        require(_portfolio != address(0), "BV-ZADDR-01");
        __AccessControl_init();
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        portfolio = IPortfolioSub(_portfolio);
        incentiveDistributor = _incentiveDistributor;
    }

    /**
     * @notice  Accepts native ALOT
     * @dev     Required. PortfolioSub pushes native ALOT to any holder of an ALOT balance via autoGas,
     * and PortfolioBridgeMain refunds the fee payer with a zero value call during withdrawals, so
     * without this burnAlot reverts with PB-UFPR-01.
     */
    receive() external payable {}

    /**
     * @notice  Forwards a whitelisted call to its trusted target with this contract as msg.sender
     * @dev     Used by the converter bot to place and cancel orders on TradePairs. Authorises the
     * selector only, never its arguments.
     */
    fallback() external payable onlyRole(CONVERTER_ROLE) {
        require(msg.data.length >= 4, "BV-CDTS-01");
        address target = whitelistedFunctions[msg.sig];
        require(target != address(0), "BV-FSNW-01");

        (bool success, ) = target.call{value: msg.value}(msg.data);
        _returnData(success);
    }

    /**
     * @notice  Sends ALOT to the burner on the destination chain, where it is destroyed
     * @dev     One way. The route is fixed at deployment, see burner and burnChainId. The amount that
     * arrives is lower than `_amount` because bridge fees are deducted in transit, so AlotBurner reads
     * its own balance rather than trusting a messaged figure.
     * @param   _amount  ALOT to send
     */
    function burnAlot(uint256 _amount) external onlyRole(TREASURER_ROLE) {
        require(_amount > 0, "BV-ZAMT-01");
        portfolio.withdrawToken(
            address(this),
            UtilsLibrary.addressToBytes32(burner),
            ALOT,
            _amount,
            BURN_BRIDGE,
            burnChainId,
            bytes1(0)
        );
        emit BurnCommitted(_amount);
    }

    /**
     * @notice  Pays the rewards leg to the incentive distributor
     * @dev     Symbol is a parameter so rewards can be paid in stablecoins rather than in the ALOT the
     * buyback just acquired, which would create sell pressure with tokens bought to reduce supply.
     * @param   _symbol  Symbol to pay out
     * @param   _amount  Amount to send
     */
    function sendRewards(bytes32 _symbol, uint256 _amount) external onlyRole(TREASURER_ROLE) {
        require(incentiveDistributor != address(0), "BV-IDNS-01");
        require(_amount > 0, "BV-ZAMT-01");
        portfolio.transferToken(incentiveDistributor, _symbol, _amount);
        emit RewardsPaid(_symbol, _amount);
    }

    /**
     * @notice  Sets the PortfolioSub address
     * @param   _portfolio  New PortfolioSub address
     */
    function setPortfolio(address _portfolio) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_portfolio != address(0), "BV-ZADDR-01");
        emit AddressSet("BUYBACKVAULT", "SET_PORTFOLIO", address(portfolio), _portfolio);
        portfolio = IPortfolioSub(_portfolio);
    }

    /**
     * @notice  Sets the rewards distributor address
     * @param   _incentiveDistributor  New rewards distributor address
     */
    function setIncentiveDistributor(address _incentiveDistributor) external onlyRole(DEFAULT_ADMIN_ROLE) {
        emit AddressSet("BUYBACKVAULT", "SET_INCENTIVEDISTRIBUTOR", incentiveDistributor, _incentiveDistributor);
        incentiveDistributor = _incentiveDistributor;
    }

    /**
     * @notice  Marks a contract as a valid dispatch target
     * @param   _target  Contract address
     * @param   _trusted  True to trust, false to remove
     */
    function setTrustedContract(address _target, bool _trusted) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_target != address(0), "BV-ZADDR-01");
        trustedContracts[_target] = _trusted;
        emit TrustedContractUpdate(_target, _trusted);
    }

    /**
     * @notice  Whitelists a batch of function signatures against their targets
     * @param   _funcSignatures  Selectors to whitelist
     * @param   _targets  Corresponding target contracts
     */
    function setWhitelistedFunctions(
        bytes4[] calldata _funcSignatures,
        address[] calldata _targets
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 len = _funcSignatures.length;
        require(len == _targets.length && len > 0, "BV-ARLM-01");
        for (uint256 i = 0; i < len; ++i) {
            _setWhitelistedFunction(_funcSignatures[i], _targets[i]);
        }
    }

    /**
     * @notice  Removes a whitelisted function
     * @param   _funcSignature  Selector to remove
     */
    function removeWhitelistedFunction(bytes4 _funcSignature) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(whitelistedFunctions[_funcSignature] != address(0), "BV-FSNW-01");
        delete whitelistedFunctions[_funcSignature];
        emit WhitelistedFunctionUpdate(_funcSignature, address(0));
    }

    /**
     * @notice  Whitelists one selector against a trusted target
     * @dev     A selector can only map to one target. Never whitelist transferToken, bulkTransferTokens,
     * withdrawToken or withdrawNative: the dispatcher cannot constrain arguments, so any of those would
     * let the converter bot move the vault's balance anywhere.
     * @param   _funcSignature  Selector to whitelist
     * @param   _target  Trusted target contract
     */
    function _setWhitelistedFunction(bytes4 _funcSignature, address _target) private {
        require(trustedContracts[_target], "BV-IVTC-01");
        address existing = whitelistedFunctions[_funcSignature];
        require(existing == address(0) || existing == _target, "BV-SEAO-01");
        whitelistedFunctions[_funcSignature] = _target;
        emit WhitelistedFunctionUpdate(_funcSignature, _target);
    }

    /**
     * @notice  Bubbles the target's return data or revert reason
     * @param   _success  Whether the forwarded call succeeded
     */
    function _returnData(bool _success) private pure {
        assembly {
            let size := returndatasize()
            returndatacopy(0, 0, size)
            switch _success
            case 0 {
                revert(0, size)
            }
            default {
                return(0, size)
            }
        }
    }
}
