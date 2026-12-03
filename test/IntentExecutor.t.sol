// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin-v5/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin-upgradeable-v5/proxy/utils/Initializable.sol";
import {DexalotRouter} from "contracts/DexalotRouter.sol";
import {DexalotRFQ} from "contracts/DexalotRFQ.sol";
import {IntentExecutor} from "contracts/IntentExecutor.sol";
import "contracts/interfaces/IDexalotRFQ.sol";
import "contracts/interfaces/IUniswapXReactor.sol";
import "contracts/mocks/MockToken.sol";

/// @dev Follows UniswapX BaseReactor.executeWithCallback: input to filler, callback, outputs pulled from filler
///      (native paid from reactor balance), leftover native refunded. The order bytes are an abi encoded
///      ResolvedOrder and the swapper approves this contract instead of Permit2.
contract MockUniswapXReactor {
    function executeWithCallback(SignedOrder calldata _order, bytes calldata _callbackData) external payable {
        ResolvedOrder[] memory orders = new ResolvedOrder[](1);
        orders[0] = abi.decode(_order.order, (ResolvedOrder));
        ResolvedOrder memory order = orders[0];
        IERC20(order.input.token).transferFrom(order.info.swapper, msg.sender, order.input.amount);

        IUniswapXReactorCallback(msg.sender).reactorCallback(orders, _callbackData);

        for (uint256 i = 0; i < order.outputs.length; i++) {
            OutputToken memory output = order.outputs[i];
            if (output.token == address(0)) {
                (bool ok, ) = output.recipient.call{value: output.amount}("");
                require(ok, "native fill failed");
            } else {
                IERC20(output.token).transferFrom(msg.sender, output.recipient, output.amount);
            }
        }
        if (address(this).balance > 0) {
            (bool ok, ) = msg.sender.call{value: address(this).balance}("");
            require(ok, "refund failed");
        }
    }

    receive() external payable {}
}

/// @dev Reactor that cannot be paid native: it has no receive, as a reactor version without native outputs would
contract NativeRejectingReactor {
    function executeWithCallback(SignedOrder calldata _order, bytes calldata _callbackData) external {
        ResolvedOrder[] memory orders = new ResolvedOrder[](1);
        orders[0] = abi.decode(_order.order, (ResolvedOrder));
        IERC20(orders[0].input.token).transferFrom(orders[0].info.swapper, msg.sender, orders[0].input.amount);
        IUniswapXReactorCallback(msg.sender).reactorCallback(orders, _callbackData);
    }
}

contract IntentExecutorTest is Test {
    DexalotRouter router;
    DexalotRFQ rfq;
    IntentExecutor executor;
    MockUniswapXReactor reactor;

    address owner = address(0xABCD);
    address filler = address(0xF111);
    address swapper = address(0x5A1);
    address feeRecipient = address(0xFEE);
    address protocolFeeRecipient = address(0xFEE2);
    uint256 signerPrivateKey = 0x1234;
    address swapSigner;

    MockToken mockUSDC;
    MockToken mockWETH;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ORDER_TYPEHASH =
        keccak256(
            "Order(uint256 nonceAndMeta,uint128 expiry,address makerAsset,address takerAsset,address maker,address taker,uint256 makerAmount,uint256 takerAmount)"
        );

    function setUp() public {
        vm.startPrank(owner);
        DexalotRouter impl = new DexalotRouter();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(impl),
            abi.encodeWithSelector(DexalotRouter.initialize.selector, owner)
        );
        router = DexalotRouter(payable(address(proxy)));

        swapSigner = vm.addr(signerPrivateKey);
        rfq = new DexalotRFQ(swapSigner, owner, address(0), false, address(router));
        router.setAllowedRFQ(address(rfq), true);

        reactor = new MockUniswapXReactor();
        executor = _deployExecutor(owner, filler, address(reactor), address(router));

        mockUSDC = new MockToken("USD Coin", "USDC", 6);
        mockWETH = new MockToken("Wrapped Ether", "WETH", 18);
        mockUSDC.mint(address(rfq), 100_000e6);
        mockWETH.mint(address(rfq), 100e18);
        vm.deal(address(rfq), 100 ether);
        mockWETH.mint(swapper, 10e18);

        address[] memory tokens = new address[](2);
        tokens[0] = address(mockUSDC);
        tokens[1] = address(mockWETH);
        vm.stopPrank();

        vm.prank(filler);
        executor.setApprovals(tokens);

        vm.prank(swapper);
        mockWETH.approve(address(reactor), type(uint256).max);
    }

    function _deployExecutor(
        address _admin,
        address _filler,
        address _reactor,
        address _router
    ) internal returns (IntentExecutor) {
        IntentExecutor impl = new IntentExecutor();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(impl),
            abi.encodeCall(IntentExecutor.initialize, (_admin, _filler, _reactor, _router))
        );
        return IntentExecutor(payable(address(proxy)));
    }

    function test_fillUniswapX_ERC20ToERC20_WithFeeOutput() public {
        // swapper sells 1 WETH for 1990 USDC plus a 10 USDC interface fee
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1e18,
            1
        );

        vm.expectEmit(address(rfq));
        emit DexalotRFQ.SwapExecuted(
            rfqOrder.nonceAndMeta,
            address(executor),
            bytes32(uint256(uint160(address(executor)))),
            uint32(block.chainid),
            address(mockWETH),
            bytes32(uint256(uint160(address(mockUSDC)))),
            1e18,
            2000e6
        );
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(mockUSDC.balanceOf(swapper), 1990e6, "swapper output");
        assertEq(mockUSDC.balanceOf(feeRecipient), 10e6, "fee output");
        assertEq(mockWETH.balanceOf(swapper), 9e18, "swapper input");
        assertEq(mockWETH.balanceOf(address(rfq)), 101e18, "rfq input");
        assertEq(mockUSDC.balanceOf(address(rfq)), 98_000e6, "rfq output");
        assertEq(mockUSDC.balanceOf(address(executor)), 0, "executor usdc");
        assertEq(mockWETH.balanceOf(address(executor)), 0, "executor weth");
    }

    function test_fillUniswapX_ERC20ToNative() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(0), 0.99 ether, 0.01 ether);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(0),
            address(mockWETH),
            1 ether,
            1e18,
            2
        );

        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(swapper.balance, 0.99 ether, "swapper output");
        assertEq(feeRecipient.balance, 0.01 ether, "fee output");
        assertEq(address(rfq).balance, 99 ether, "rfq output");
        assertEq(address(executor).balance, 0, "executor native");
        assertEq(address(reactor).balance, 0, "reactor native");
    }

    function test_fillUniswapX_QuoteHeadroomStaysInRFQ() public {
        // quote allows up to 2005 USDC for outputs totalling 2000, the extra 5 never leaves the vault RFQ
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2005e6,
            1e18,
            3
        );

        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(mockUSDC.balanceOf(address(executor)), 0, "executor keeps nothing");
        assertEq(mockUSDC.balanceOf(address(rfq)), 100_000e6 - 2000e6, "rfq paid only what the order owed");
        assertEq(mockUSDC.balanceOf(swapper), 1990e6, "swapper output");
    }

    function test_fillUniswapX_RevertIf_QuoteBelowOutputs() public {
        // a quote below the order's outputs is rejected by the RFQ, a balance held here can't cover it
        vm.prank(owner);
        mockUSDC.mint(address(executor), 1000e6);
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            1999e6,
            1e18,
            4
        );

        vm.prank(filler);
        vm.expectRevert("RF-IMKA-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fillUniswapX_RevertIf_RFQPaysLessThanAsked() public {
        // a quote flagged to always slip pays out less than intentSwap asked for, a balance held here can't cover it
        vm.startPrank(owner);
        mockUSDC.mint(address(executor), 1000e6);
        rfq.grantRole(rfq.VOLATILITY_ADMIN_ROLE(), owner);
        uint256[] memory keys = new uint256[](1);
        uint24[] memory points = new uint24[](1);
        (keys[0], points[0]) = (1, 100);
        rfq.setSlippagePoints(keys, points);
        vm.stopPrank();

        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1e18,
            (uint256(0x81) << 88) | 5
        );

        vm.prank(filler);
        vm.expectRevert("IE-IOUT-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fillUniswapX_RevertIf_NotFiller() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1e18,
            5
        );

        vm.prank(swapper);
        vm.expectRevert();
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fillUniswapX_RevertIf_RFQNotAllowedByRouter() public {
        vm.prank(owner);
        router.setAllowedRFQ(address(rfq), false);
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1e18,
            6
        );

        vm.prank(filler);
        vm.expectRevert("DR-IRMA-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fillUniswapX_RevertIf_TakerNotExecutor() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, ) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 1e18, 7);
        rfqOrder.taker = filler;

        vm.prank(filler);
        vm.expectRevert("IE-IVTK-01");
        executor.fillUniswapX(order, rfqOrder, _signOrder(rfqOrder));
    }

    function test_fillUniswapX_RevertIf_DestTraderNotExecutor() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, ) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 1e18, 8);
        rfqOrder.nonceAndMeta = (uint256(uint160(filler)) << 96) | 8;

        vm.prank(filler);
        vm.expectRevert("IE-IVTK-01");
        executor.fillUniswapX(order, rfqOrder, _signOrder(rfqOrder));
    }

    function test_fillUniswapX_RevertIf_InputMismatch() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        // quote asks for more input than the order provides: the RFQ refuses the worse price
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1.1e18,
            9
        );
        vm.prank(filler);
        vm.expectRevert("RF-ITKA-01");
        executor.fillUniswapX(order, rfqOrder, sig);

        // quote for a different input token
        (rfqOrder, sig) = _rfqQuote(address(mockUSDC), address(mockUSDC), 2000e6, 2000e6, 10);
        vm.prank(filler);
        vm.expectRevert("IE-IVIN-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fillUniswapX_RevertIf_MixedOutputTokens() public {
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        ResolvedOrder memory resolved = abi.decode(order.order, (ResolvedOrder));
        // neither the output token nor the input token
        resolved.outputs[1].token = address(new MockToken("Other", "OTH", 18));
        order.order = abi.encode(resolved);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            2000e6,
            1e18,
            10
        );

        vm.prank(filler);
        vm.expectRevert("IE-IVOT-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    /// @dev Order with a third output in the input token, as the reactor adds for an input side protocol fee
    function _orderWithInputFee(uint256 _fee) internal view returns (SignedOrder memory order) {
        order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        ResolvedOrder memory resolved = abi.decode(order.order, (ResolvedOrder));
        OutputToken[] memory outputs = new OutputToken[](3);
        (outputs[0], outputs[1]) = (resolved.outputs[0], resolved.outputs[1]);
        outputs[2] = OutputToken(address(mockWETH), _fee, protocolFeeRecipient);
        resolved.outputs = outputs;
        order.order = abi.encode(resolved);
    }

    function test_fillUniswapX_InputTokenFee_PaidFromTheInput() public {
        // 5 bps of the 1 WETH input goes to the protocol, the vault is quoted for the rest
        SignedOrder memory order = _orderWithInputFee(0.0005e18);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 0.9995e18, 30);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(mockWETH.balanceOf(protocolFeeRecipient), 0.0005e18, "protocol fee in the input token");
        assertEq(mockWETH.balanceOf(address(rfq)), 100.9995e18, "vault got the input less the fee");
        assertEq(mockUSDC.balanceOf(swapper), 1990e6, "swapper output");
        assertEq(mockUSDC.balanceOf(feeRecipient), 10e6, "fee output");
        assertEq(mockWETH.balanceOf(address(executor)), 0, "executor weth");
        assertEq(mockUSDC.balanceOf(address(executor)), 0, "executor usdc");
    }

    function test_fillUniswapX_RevertIf_QuoteLeavesNoRoomForInputFee() public {
        // WETH already in the executor must not pay the fee for a quote that spends the whole input
        vm.prank(owner);
        mockWETH.mint(address(executor), 1e18);
        SignedOrder memory order = _orderWithInputFee(0.0005e18);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 1e18, 31);
        vm.prank(filler);
        vm.expectRevert("RF-ITKA-01");
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(mockWETH.balanceOf(address(executor)), 1e18, "executor weth untouched");
    }

    function test_reactorCallback_RevertIf_NotReactor() public {
        ResolvedOrder[] memory orders = new ResolvedOrder[](1);
        vm.prank(filler);
        vm.expectRevert("IE-OREA-01");
        executor.reactorCallback(orders, "");
    }

    function test_reactorCallback_RevertIf_MultipleOrders() public {
        ResolvedOrder[] memory orders = new ResolvedOrder[](2);
        vm.prank(address(reactor));
        vm.expectRevert("IE-OSOF-01");
        executor.reactorCallback(orders, "");
    }

    function test_setApprovals_RevertIf_NotFiller() public {
        address[] memory tokens = new address[](1);
        tokens[0] = address(mockUSDC);
        // not the admin either, approvals belong to the filler bot
        vm.prank(owner);
        vm.expectRevert();
        executor.setApprovals(tokens);
        vm.prank(swapper);
        vm.expectRevert();
        executor.setApprovals(tokens);
    }

    function test_sweep_RevertIf_NotAdmin() public {
        vm.prank(filler);
        vm.expectRevert();
        executor.sweep(address(mockUSDC), payable(filler), 0);
    }

    function test_initialize_RevertIf_ZeroAddress() public {
        address impl = address(new IntentExecutor());
        vm.expectRevert("IE-ZADR-01");
        new ERC1967Proxy(impl, abi.encodeCall(IntentExecutor.initialize, (owner, filler, address(0), address(router))));
        vm.expectRevert("IE-ZADR-01");
        new ERC1967Proxy(
            impl,
            abi.encodeCall(IntentExecutor.initialize, (address(0), filler, address(reactor), address(router)))
        );
        vm.expectRevert("IE-ZADR-01");
        new ERC1967Proxy(impl, abi.encodeCall(IntentExecutor.initialize, (owner, filler, address(reactor), address(0))));
        vm.expectRevert("IE-ZADR-01");
        new ERC1967Proxy(
            impl,
            abi.encodeCall(IntentExecutor.initialize, (owner, address(0), address(reactor), address(router)))
        );
    }

    function test_initialize_SetsRolesAndAddresses() public view {
        assertTrue(executor.hasRole(executor.DEFAULT_ADMIN_ROLE(), owner), "admin");
        assertTrue(executor.hasRole(executor.FILLER_ROLE(), filler), "filler");
        assertEq(address(executor.reactor()), address(reactor), "reactor");
        assertEq(executor.router(), address(router), "router");
    }

    function test_initialize_RevertIf_CalledAgain() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        executor.initialize(swapper, swapper, address(reactor), address(router));
    }

    function test_initialize_RevertIf_CalledOnImplementation() public {
        IntentExecutor impl = new IntentExecutor();
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(owner, filler, address(reactor), address(router));
    }

    function test_upgrade_ByAdminKeepsState() public {
        IntentExecutor newImpl = new IntentExecutor();
        vm.prank(owner);
        executor.upgradeToAndCall(address(newImpl), "");
        assertTrue(executor.hasRole(executor.FILLER_ROLE(), filler), "filler kept");
        assertEq(address(executor.reactor()), address(reactor), "reactor kept");
        assertEq(mockWETH.allowance(address(executor), address(router)), type(uint256).max, "approvals kept");
    }

    function test_upgrade_RevertIf_NotAdmin() public {
        IntentExecutor newImpl = new IntentExecutor();
        vm.expectRevert(
            abi.encodeWithSelector(
                bytes4(keccak256("AccessControlUnauthorizedAccount(address,bytes32)")),
                filler,
                executor.DEFAULT_ADMIN_ROLE()
            )
        );
        vm.prank(filler);
        executor.upgradeToAndCall(address(newImpl), "");
    }

    function test_revokeApprovals_ByAdminBlocksFills() public {
        address[] memory tokens = new address[](1);
        tokens[0] = address(mockWETH);
        vm.prank(owner);
        executor.revokeApprovals(tokens);
        assertEq(mockWETH.allowance(address(executor), address(router)), 0, "router allowance revoked");
        assertEq(mockWETH.allowance(address(executor), address(reactor)), 0, "reactor allowance revoked");
        assertEq(mockUSDC.allowance(address(executor), address(router)), type(uint256).max, "other token untouched");

        // without the input allowance the router can't pull the swapper's WETH from the executor
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 1e18, 20);
        vm.prank(filler);
        vm.expectRevert();
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(mockWETH.balanceOf(swapper), 10e18, "swapper input untouched");
    }

    function test_revokeApprovals_RevertIf_NotAdmin() public {
        address[] memory tokens = new address[](1);
        tokens[0] = address(mockWETH);
        vm.expectRevert(
            abi.encodeWithSelector(
                bytes4(keccak256("AccessControlUnauthorizedAccount(address,bytes32)")),
                filler,
                executor.DEFAULT_ADMIN_ROLE()
            )
        );
        vm.prank(filler);
        executor.revokeApprovals(tokens);
    }

    function test_setApprovals_SetsMaxForRouterAndReactor() public {
        MockToken token = new MockToken("Tether", "USDT", 6);
        address[] memory tokens = new address[](1);
        tokens[0] = address(token);
        vm.prank(filler);
        executor.setApprovals(tokens);
        assertEq(token.allowance(address(executor), address(router)), type(uint256).max, "router allowance");
        assertEq(token.allowance(address(executor), address(reactor)), type(uint256).max, "reactor allowance");

        // setting again keeps them at max, there is no way to lower them
        vm.prank(filler);
        executor.setApprovals(tokens);
        assertEq(token.allowance(address(executor), address(router)), type(uint256).max, "router allowance kept");
    }

    function test_sweep_Native() public {
        vm.deal(address(executor), 1 ether);
        address payable to = payable(makeAddr("sweepTo"));
        vm.prank(owner);
        executor.sweep(address(0), to, 0.4 ether);
        assertEq(to.balance, 0.4 ether, "swept");
        assertEq(address(executor).balance, 0.6 ether, "left");
    }

    function test_sweep_RevertIf_NativeRecipientRejects() public {
        vm.deal(address(executor), 1 ether);
        vm.prank(owner);
        vm.expectRevert("IE-FNTS-01");
        // the token contract has no receive
        executor.sweep(address(0), payable(address(mockUSDC)), 1 ether);
    }

    function test_fillUniswapX_RevertIf_ReactorRejectsNative() public {
        NativeRejectingReactor rejecting = new NativeRejectingReactor();
        // the helpers quote for and build orders against `executor`
        executor = _deployExecutor(owner, filler, address(rejecting), address(router));
        address[] memory tokens = new address[](1);
        tokens[0] = address(mockWETH);
        vm.prank(filler);
        executor.setApprovals(tokens);
        vm.prank(swapper);
        mockWETH.approve(address(rejecting), type(uint256).max);

        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(0), 0.99 ether, 0.01 ether);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(0), address(mockWETH), 1 ether, 1e18, 21);
        vm.prank(filler);
        vm.expectRevert("IE-FNTR-01");
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(mockWETH.balanceOf(swapper), 10e18, "swapper input untouched");
    }

    function test_fillUniswapX_InputBelowQuoteFillsAtTheQuotedPrice() public {
        // quoted 2100 USDC for 1.05 WETH (2000 a WETH). The order gives only 1 WETH for 2000 USDC owed: below the
        // quoted input but at the quoted price, so it fills and the other 100 USDC stay in the RFQ
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), 2100e6, 1.05e18, 24);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(mockUSDC.balanceOf(swapper), 1990e6, "swapper output");
        assertEq(mockWETH.balanceOf(address(rfq)), 101e18, "rfq took the whole input");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore - 2000e6, "rfq paid only what is owed");
        assertEq(mockWETH.balanceOf(address(executor)), 0, "nothing left in the executor");
    }

    function test_fillUniswapX_InputAboveQuoteGoesToRFQ() public {
        // the order gives 1 WETH, the quote only needs 0.9 of it for the full output: all 1 goes to the RFQ
        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), 1990e6, 10e6);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), 2000e6, 0.9e18, 22);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(mockUSDC.balanceOf(swapper), 1990e6, "swapper output");
        assertEq(mockWETH.balanceOf(swapper), 9e18, "swapper paid the full input");
        assertEq(mockWETH.balanceOf(address(rfq)), 101e18, "rfq took all of the input");
        assertEq(mockWETH.balanceOf(address(executor)), 0, "nothing left in the executor");
    }

    /// @dev For any order and any quote that covers it: the swapper and the fee recipient get exactly what the
    ///      order names, the vault gets exactly the input it quoted for, and whatever the quote pays above the
    ///      order's outputs stays in the executor. Nothing the executor held before is spent.
    function testFuzz_fillUniswapX_PaysOutputsExactlyAndLeavesHeadroomInRFQ(
        uint256 _in,
        uint256 _swapperOut,
        uint256 _feeOut,
        uint256 _headroom,
        uint256 _held
    ) public {
        _in = bound(_in, 1, 10e18);
        _swapperOut = bound(_swapperOut, 1, 50_000e6);
        _feeOut = bound(_feeOut, 0, 1_000e6);
        _headroom = bound(_headroom, 0, 1_000e6);
        _held = bound(_held, 0, 5_000e6);
        vm.prank(owner);
        mockUSDC.mint(address(executor), _held);

        SignedOrder memory order = _uniswapXOrder(address(mockWETH), _in, address(mockUSDC), _swapperOut, _feeOut);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(
            address(mockUSDC),
            address(mockWETH),
            _swapperOut + _feeOut + _headroom,
            _in,
            24
        );
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(mockUSDC.balanceOf(swapper), _swapperOut, "swapper output");
        assertEq(mockUSDC.balanceOf(feeRecipient), _feeOut, "fee output");
        assertEq(mockUSDC.balanceOf(address(executor)), _held, "executor gains nothing");
        assertEq(mockWETH.balanceOf(address(rfq)), 100e18 + _in, "vault input");
        assertEq(mockUSDC.balanceOf(address(rfq)), 100_000e6 - _swapperOut - _feeOut, "vault paid only the outputs");
        assertEq(mockWETH.balanceOf(address(executor)), 0, "no input left behind");
    }

    /// @dev A quote that pays less than the order's outputs never fills, however much the executor already holds
    function testFuzz_fillUniswapX_RevertIf_QuoteShort(uint256 _out, uint256 _short, uint256 _held) public {
        _out = bound(_out, 2, 50_000e6);
        _short = bound(_short, 1, _out - 1);
        _held = bound(_held, 0, 100_000e6);
        vm.prank(owner);
        mockUSDC.mint(address(executor), _held);

        SignedOrder memory order = _uniswapXOrder(address(mockWETH), 1e18, address(mockUSDC), _out, 0);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(mockUSDC), address(mockWETH), _out - _short, 1e18, 25);
        vm.prank(filler);
        vm.expectRevert("RF-IMKA-01");
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    /// @dev Builds a mock UniswapX order: input from swapper, output to swapper plus a fee output.
    function _uniswapXOrder(
        address inToken,
        uint256 inAmount,
        address outToken,
        uint256 swapperOut,
        uint256 feeOut
    ) internal view returns (SignedOrder memory) {
        OutputToken[] memory outputs = new OutputToken[](2);
        outputs[0] = OutputToken(outToken, swapperOut, swapper);
        outputs[1] = OutputToken(outToken, feeOut, feeRecipient);
        ResolvedOrder memory resolved = ResolvedOrder({
            info: OrderInfo(address(reactor), swapper, 1, block.timestamp + 60, address(0), ""),
            input: InputToken(inToken, inAmount, inAmount),
            outputs: outputs,
            sig: "",
            hash: bytes32(0)
        });
        return SignedOrder(abi.encode(resolved), "");
    }

    /// @dev RFQ quote with taker and destTrader set to the executor, signed by the vault's swap signer.
    function _rfqQuote(
        address makerAsset,
        address takerAsset,
        uint256 makerAmount,
        uint256 takerAmount,
        uint256 nonce
    ) internal view returns (IDexalotRFQ.Order memory order, bytes memory signature) {
        order = IDexalotRFQ.Order({
            nonceAndMeta: (uint256(uint160(address(executor))) << 96) | nonce,
            expiry: uint128(block.timestamp + 120),
            makerAsset: makerAsset,
            takerAsset: takerAsset,
            maker: address(rfq),
            taker: address(executor),
            makerAmount: makerAmount,
            takerAmount: takerAmount
        });
        signature = _signOrder(order);
    }

    function _signOrder(IDexalotRFQ.Order memory order) internal view returns (bytes memory) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("Dexalot")),
                keccak256(bytes("2")),
                block.chainid,
                address(rfq)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                ORDER_TYPEHASH,
                order.nonceAndMeta,
                order.expiry,
                order.makerAsset,
                order.takerAsset,
                order.maker,
                order.taker,
                order.makerAmount,
                order.takerAmount
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            signerPrivateKey,
            keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash))
        );
        return abi.encodePacked(r, s, v);
    }
}
