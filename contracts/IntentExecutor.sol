// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-upgradeable-v5/access/extensions/AccessControlEnumerableUpgradeable.sol";
import "@openzeppelin-upgradeable-v5/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";
import "./interfaces/IDexalotRFQ.sol";
import "./interfaces/IUniswapXReactor.sol";

/**
 * @title IntentExecutor
 * @notice Fills intent orders from OmniVault DexalotRFQ inventory. Supports UniswapX: the filler bot calls
 *         fillUniswapX, the reactor sends the swapper's input here and calls back reactorCallback, which swaps the
 *         input on a vault's DexalotRFQ via DexalotRouter (which enforces the allowed RFQ list) using a quote signed
 *         by that vault's swap signer for this contract, then pays the output for the reactor to send to the swapper.
 *         Pays the RFQ all of the input and takes only what each order owes, at the quoted price or better for the
 *         vault, so it holds no balance between transactions; anything left here can be swept by the admin.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2026 Dexalot.

contract IntentExecutor is IUniswapXReactorCallback, AccessControlEnumerableUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // version
    bytes32 public constant VERSION = bytes32("1.0.0");
    // Role for the EOA filler bot
    bytes32 public constant FILLER_ROLE = keccak256("FILLER_ROLE");

    // UniswapX reactor the orders are filled through
    IUniswapXReactor public reactor;
    // DexalotRouter, forwards intentSwap only to its allowed RFQs
    address public router;

    uint256[50] private __gap; // gap for future storage variables

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Sets the reactor and router, and grants the admin and filler roles
     * @param _admin The address to be granted the admin role
     * @param _filler The filler bot's address, granted the filler role
     * @param _reactor The UniswapX reactor
     * @param _router The DexalotRouter
     */
    function initialize(address _admin, address _filler, address _reactor, address _router) public initializer {
        require(
            _admin != address(0) && _filler != address(0) && _reactor != address(0) && _router != address(0),
            "IE-ZADR-01"
        );
        __AccessControlEnumerable_init();
        reactor = IUniswapXReactor(_reactor);
        router = _router;
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(FILLER_ROLE, _filler);
    }

    /**
     * @notice Allows the contract to receive native output from DexalotRFQ and refunds from the reactor
     */
    receive() external payable {}

    /**
     * @notice Approves the router (input) and reactor (output) once per token instead of on every fill
     * @dev Called by the filler bot the first time it trades a token. Both spenders are fixed and only pull from
     *      msg.sender, so they can only use these allowances during a call made by this contract. Always the
     *      max allowance, only the admin can revoke.
     * @param _tokens Tokens to approve
     */
    function setApprovals(address[] calldata _tokens) external onlyRole(FILLER_ROLE) {
        for (uint256 i = 0; i < _tokens.length; i++) {
            IERC20(_tokens[i]).forceApprove(router, type(uint256).max);
            IERC20(_tokens[i]).forceApprove(address(reactor), type(uint256).max);
        }
    }

    /**
     * @notice Revokes the router and reactor allowances, e.g. if either is compromised
     * @param _tokens Tokens to revoke
     */
    function revokeApprovals(address[] calldata _tokens) external onlyRole(DEFAULT_ADMIN_ROLE) {
        for (uint256 i = 0; i < _tokens.length; i++) {
            IERC20(_tokens[i]).forceApprove(router, 0);
            IERC20(_tokens[i]).forceApprove(address(reactor), 0);
        }
    }

    /**
     * @notice Fills a single UniswapX order using a vault DexalotRFQ quote
     * @param _order Signed UniswapX order from the UniswapX orders API
     * @param _rfqOrder DexalotRFQ order with maker set to the vault's DexalotRFQ, taker and destTrader set to this contract
     * @param _rfqSignature Signature of the DexalotRFQ order by the vault's swap signer
     */
    function fillUniswapX(
        SignedOrder calldata _order,
        IDexalotRFQ.Order calldata _rfqOrder,
        bytes calldata _rfqSignature
    ) external onlyRole(FILLER_ROLE) {
        reactor.executeWithCallback(_order, abi.encode(_rfqOrder, _rfqSignature));
    }

    /**
     * @notice Called by the reactor after the swapper's input has been sent here
     * @param _resolvedOrders Resolved orders, only single order fills are supported
     * @param _callbackData Encoded DexalotRFQ order and signature
     */
    function reactorCallback(ResolvedOrder[] calldata _resolvedOrders, bytes calldata _callbackData) external override {
        require(msg.sender == address(reactor), "IE-OREA-01");
        require(_resolvedOrders.length == 1, "IE-OSOF-01");
        (IDexalotRFQ.Order memory rfqOrder, bytes memory rfqSignature) = abi.decode(
            _callbackData,
            (IDexalotRFQ.Order, bytes)
        );
        ResolvedOrder calldata order = _resolvedOrders[0];

        require(
            rfqOrder.taker == address(this) && address(uint160(rfqOrder.nonceAndMeta >> 96)) == address(this),
            "IE-IVTK-01"
        );
        // outputs to the swapper and fee recipients are in the output token. The reactor can also add a protocol
        // fee charged in the input token, that one is paid out of the swapper's input.
        address outToken = rfqOrder.makerAsset;
        uint256 outTotal;
        uint256 inputFee;
        for (uint256 i = 0; i < order.outputs.length; i++) {
            if (order.outputs[i].token == outToken) {
                outTotal += order.outputs[i].amount;
            } else {
                require(order.outputs[i].token == order.input.token, "IE-IVOT-01");
                inputFee += order.outputs[i].amount;
            }
        }
        // all of the input not owed as the input fee is paid to the RFQ, which checks it covers its quoted price
        require(rfqOrder.takerAsset == order.input.token && inputFee <= order.input.amount, "IE-IVIN-01");
        uint256 takerAmount = order.input.amount - inputFee;

        // only count output received in this fill so leftover surplus can never be paid out
        uint256 outBefore = _balanceOf(outToken);
        // take only what this order owes, the rest of the quoted amount stays in the vault RFQ
        IDexalotRFQ(payable(router)).intentSwap(rfqOrder, rfqSignature, outTotal, takerAmount);
        require(_balanceOf(outToken) - outBefore >= outTotal, "IE-IOUT-01");

        // reactor pulls ERC20 outputs, the input fee included, from this contract. Native outputs are paid from the
        // reactor's balance
        if (outToken == address(0)) {
            (bool success, ) = address(reactor).call{value: outTotal}("");
            require(success, "IE-FNTR-01");
        }
    }

    /**
     * @notice Withdraws anything left in this contract, i.e. tokens sent to it by mistake
     * @param _token Token to withdraw, address(0) for native
     * @param _to Recipient
     * @param _amount Amount to withdraw
     */
    function sweep(address _token, address payable _to, uint256 _amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_token == address(0)) {
            (bool success, ) = _to.call{value: _amount}("");
            require(success, "IE-FNTS-01");
        } else {
            IERC20(_token).safeTransfer(_to, _amount);
        }
    }

    /**
     * @notice Only the admin can upgrade the contract
     * @param newImplementation The address of the new implementation
     */
    function _authorizeUpgrade(address newImplementation) internal override onlyRole(DEFAULT_ADMIN_ROLE) {}

    function _balanceOf(address _token) private view returns (uint256) {
        return _token == address(0) ? address(this).balance : IERC20(_token).balanceOf(address(this));
    }
}
