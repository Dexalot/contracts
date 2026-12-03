// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin-v5/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "@openzeppelin-v5/proxy/ERC1967/ERC1967Proxy.sol";
import {DexalotRouter} from "contracts/DexalotRouter.sol";
import {DexalotRFQ} from "contracts/DexalotRFQ.sol";
import {IntentExecutor} from "contracts/IntentExecutor.sol";
import "contracts/interfaces/IDexalotRFQ.sol";
import "contracts/interfaces/IUniswapXReactor.sol";

// UniswapX V3 Dutch order, mirrors UniswapX src/lib/V3DutchOrderLib.sol. Field order must match, the reactor
// abi decodes the order bytes into these.
struct CosignerData {
    uint256 decayStartBlock;
    address exclusiveFiller;
    uint256 exclusivityOverrideBps;
    uint256 inputAmount;
    uint256[] outputAmounts;
}

struct NonlinearDutchDecay {
    uint256 relativeBlocks;
    int256[] relativeAmounts;
}

struct V3DutchInput {
    address token;
    uint256 startAmount;
    NonlinearDutchDecay curve;
    uint256 maxAmount;
    uint256 adjustmentPerGweiBaseFee;
}

struct V3DutchOutput {
    address token;
    uint256 startAmount;
    NonlinearDutchDecay curve;
    address recipient;
    uint256 minAmount;
    uint256 adjustmentPerGweiBaseFee;
}

struct V3DutchOrder {
    OrderInfo info;
    address cosigner;
    uint256 startingBaseFee;
    V3DutchInput baseInput;
    V3DutchOutput[] baseOutputs;
    CosignerData cosignerData;
    bytes cosignature;
}

interface IPermit2 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

interface IReactorFees {
    function owner() external view returns (address);

    function setProtocolFeeController(address _newFeeController) external;
}

/// @dev Protocol fee controller as UniswapX could switch on: 5 bps, the reactor's maximum, in one chosen token
contract FeeControllerMock {
    address public feeToken;
    address public recipient;

    constructor(address _feeToken, address _recipient) {
        feeToken = _feeToken;
        recipient = _recipient;
    }

    function getFeeOutputs(ResolvedOrder memory _order) external view returns (OutputToken[] memory result) {
        uint256 value = address(_order.input.token) == feeToken ? _order.input.amount : 0;
        for (uint256 i = 0; i < _order.outputs.length; i++) {
            if (_order.outputs[i].token == feeToken) {
                value += _order.outputs[i].amount;
            }
        }
        result = new OutputToken[](1);
        result[0] = OutputToken(feeToken, (value * 5) / 10_000, recipient);
    }
}

/// @dev IntentExecutor against Arbitrum's real UniswapX V3DutchOrderReactor, Permit2 and DexalotRouter.
///      Run with ARB_RPC set, the tests are skipped without it:
///        ARB_RPC=<arbitrum rpc> forge test --match-path test/IntentExecutorFork.t.sol
///      Real: reactor (order decoding, cosigner and Permit2 checks, decay, callback, output collection), Permit2,
///      the router proxy (upgraded in setUp to the implementation that forwards intentSwap), WETH and USDC.
///      Test stand-ins: the DexalotRFQ, because a vault RFQ's swap signer is immutable and its key is not ours, so a
///      fresh RFQ with a test signer is added to the real router's allowed list; the swapper and the cosigner keys.
contract IntentExecutorForkTest is Test {
    address constant REACTOR = 0xB274d5F4b833b61B340b654d600A864fB604a87c;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address payable constant ROUTER = payable(0xf00240e5256e72771b46d095666594E0f40D085c);
    address constant WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    // the reactor reads the L2 block number from this precompile, which a fork does not have
    address constant ARB_SYS = 0x0000000000000000000000000000000000000064;
    uint256 constant L2_BLOCK = 500_000_000;

    DexalotRouter router = DexalotRouter(ROUTER);
    DexalotRFQ rfq;
    IntentExecutor executor;

    address owner = makeAddr("owner");
    address filler = makeAddr("filler");
    address feeRecipient = makeAddr("feeRecipient");
    uint256 swapSignerKey = 0x1234;
    uint256 swapperKey;
    uint256 cosignerKey = 0xC051;
    address swapper;
    uint256 orderNonce;
    // the cosigner's exclusivity terms for the next order built, none by default
    address exclusiveFiller;
    uint256 exclusivityOverrideBps;
    // base fee the next order built is signed at, the reactor adjusts amounts from it
    uint256 startingBaseFee;
    // how much the next order's input rises over 10 blocks, an exact output order. None by default
    uint256 inputRise;

    string constant NON_LINEAR_DECAY_TYPE = "NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)";
    string constant ORDER_INFO_TYPE =
        "OrderInfo(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData)";
    string constant TOKEN_PERMISSIONS_TYPE = "TokenPermissions(address token,uint256 amount)";
    string constant V3_DUTCH_INPUT_TYPE =
        "V3DutchInput(address token,uint256 startAmount,NonlinearDutchDecay curve,uint256 maxAmount,uint256 adjustmentPerGweiBaseFee)";
    string constant V3_DUTCH_OUTPUT_TYPE =
        "V3DutchOutput(address token,uint256 startAmount,NonlinearDutchDecay curve,address recipient,uint256 minAmount,uint256 adjustmentPerGweiBaseFee)";
    string constant V3_DUTCH_ORDER_TYPE =
        "V3DutchOrder(OrderInfo info,address cosigner,uint256 startingBaseFee,V3DutchInput baseInput,V3DutchOutput[] baseOutputs)";

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant RFQ_ORDER_TYPEHASH =
        keccak256(
            "Order(uint256 nonceAndMeta,uint128 expiry,address makerAsset,address takerAsset,address maker,address taker,uint256 makerAmount,uint256 takerAmount)"
        );

    function setUp() public {
        string memory rpc = vm.envOr("ARB_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpc);
        vm.etch(ARB_SYS, hex"00");
        _setL2Block(L2_BLOCK);

        // a fresh key: Permit2 asks an address with code for an ERC-1271 signature, and small keys have code on Arbitrum
        (swapper, swapperKey) = makeAddrAndKey("swapper");

        // vault RFQ stand-in: holds native ETH, unwraps WETH it receives and wraps what it pays out
        rfq = new DexalotRFQ(vm.addr(swapSignerKey), owner, WETH, false, ROUTER);
        // the live router is upgraded to this repo's implementation, the one that forwards intentSwap
        address newRouterImpl = address(new DexalotRouter());
        vm.startPrank(router.getRoleMember(router.DEFAULT_ADMIN_ROLE(), 0));
        router.upgradeToAndCall(newRouterImpl, "");
        router.setAllowedRFQ(address(rfq), true);
        vm.stopPrank();
        vm.deal(address(rfq), 100 ether);
        deal(USDC, address(rfq), 1_000_000e6);

        IntentExecutor impl = new IntentExecutor();
        executor = IntentExecutor(
            payable(
                address(
                    new ERC1967Proxy(
                        address(impl),
                        abi.encodeCall(IntentExecutor.initialize, (owner, filler, REACTOR, ROUTER))
                    )
                )
            )
        );
        address[] memory tokens = new address[](2);
        (tokens[0], tokens[1]) = (WETH, USDC);
        vm.prank(filler);
        executor.setApprovals(tokens);

        deal(WETH, swapper, 10e18);
        deal(USDC, swapper, 50_000e6);
        vm.startPrank(swapper);
        IERC20(WETH).approve(PERMIT2, type(uint256).max);
        IERC20(USDC).approve(PERMIT2, type(uint256).max);
        vm.stopPrank();
    }

    function test_fork_fill_WETHToUSDC_WithFeeOutput() public {
        // swapper sells 1 WETH for 2985 USDC plus a 15 USDC interface fee, the vault quotes 3000 USDC for it
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);

        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");
        assertEq(IERC20(USDC).balanceOf(feeRecipient), 15e6, "fee output");
        assertEq(IERC20(WETH).balanceOf(swapper), 9e18, "swapper input");
        assertEq(address(rfq).balance, 101 ether, "rfq unwrapped the WETH it received");
        assertEq(IERC20(USDC).balanceOf(address(rfq)), 1_000_000e6 - 3000e6, "rfq output");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
        assertEq(IERC20(WETH).balanceOf(address(executor)), 0, "executor weth");
    }

    function test_fork_fill_USDCToNativeETH() public {
        // swapper sells 3000 USDC for native ETH, the real reactor pays native outputs from its own balance
        SignedOrder memory order = _uniswapXOrder(USDC, 3000e6, _outputs(address(0), 0.995 ether, 0.005 ether, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(address(0), USDC, 1 ether, 3000e6);

        uint256 reactorBefore = REACTOR.balance;
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(swapper.balance, 0.995 ether, "swapper output");
        assertEq(feeRecipient.balance, 0.005 ether, "fee output");
        assertEq(IERC20(USDC).balanceOf(swapper), 47_000e6, "swapper input");
        assertEq(address(rfq).balance, 99 ether, "rfq output");
        assertEq(address(executor).balance, 0, "executor native");
        assertLe(REACTOR.balance, reactorBefore, "reactor kept native");
    }

    function test_fork_fill_DecayedOutput() public {
        // output decays from 3000 to 2900 USDC over 10 blocks, 5 blocks in the swapper is owed 2950
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 3000e6, 0, 100e6));
        _setL2Block(L2_BLOCK + 5);
        // the quote allows the 3000 the order started at, the vault pays only the decayed amount
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);

        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2950e6, "swapper got the decayed amount");
        assertEq(IERC20(USDC).balanceOf(address(rfq)), 1_000_000e6 - 2950e6, "rfq kept the other 50");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
    }

    // The reactor moves each output by adjustmentPerGweiBaseFee for every gwei the base fee is away from the order's
    // startingBaseFee. A base fee of zero gives the most an order can owe, which is the ceiling the bot quotes.
    function test_fork_fill_ExactOutput_RisingInputAllGoesToRFQ() public {
        // the swapper wants exactly 3000 USDC and pays from 1 WETH rising to 1.01 over 10 blocks, 1.005 at block 5.
        // The vault quoted 3000 USDC for 1 WETH: it gets all 1.005, nothing is left in the executor
        inputRise = 0.01e18;
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 3000e6, 0, 0));
        _setL2Block(L2_BLOCK + 5);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        uint256 rfqEthBefore = address(rfq).balance;

        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 3000e6, "swapper got exactly the output");
        assertEq(IERC20(WETH).balanceOf(swapper), 10e18 - 1.005e18, "swapper paid the risen input");
        assertEq(address(rfq).balance, rfqEthBefore + 1.005e18, "rfq got all of the input");
        assertEq(IERC20(WETH).balanceOf(address(executor)), 0, "executor weth");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
    }

    function test_fork_fill_ExactOutput_RevertIf_InputBelowVaultPrice() public {
        // the vault wants 1.008 WETH for 3000 USDC, at block 5 the order only gives 1.005
        inputRise = 0.01e18;
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 3000e6, 0, 0));
        _setL2Block(L2_BLOCK + 5);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1.008e18);

        vm.prank(filler);
        vm.expectRevert(bytes("RF-ITKA-01"));
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    function test_fork_fill_BaseFeeAdjustment_CeilingCoversLowestBaseFee() public {
        startingBaseFee = 2 gwei;
        V3DutchOutput[] memory outs = _outputs(USDC, 3000e6, 0, 0);
        // 1 USDC per gwei
        outs[0].adjustmentPerGweiBaseFee = 1e6;
        // ceiling = start amount + adjustment per gwei x starting base fee in gwei
        uint256 ceiling = 3000e6 + 1e6 * 2;

        vm.fee(0);
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, outs);
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, ceiling, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + ceiling, "base fee of zero owes the ceiling");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");

        // base fee unchanged from the order's: the start amount is owed, the headroom stays in the RFQ
        vm.fee(2 gwei);
        order = _uniswapXOrder(WETH, 1e18, outs);
        (rfqOrder, sig) = _rfqQuote(USDC, WETH, ceiling, 1e18);
        uint256 rfqBefore = IERC20(USDC).balanceOf(address(rfq));
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(address(rfq)), rfqBefore - 3000e6, "rfq paid the start amount");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
    }

    function test_fork_fill_RevertIf_QuoteShortOfOrderOutput() public {
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 2999e6, 1e18);

        vm.prank(filler);
        vm.expectRevert(bytes("RF-IMKA-01"));
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(WETH).balanceOf(swapper), 10e18, "swapper input untouched");
    }

    function test_fork_fill_RevertIf_OrderAlreadyFilled() public {
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        // Permit2 rejects the swapper's nonce the second time, whatever quote comes with it
        (rfqOrder, sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        vm.expectRevert();
        executor.fillUniswapX(order, rfqOrder, sig);
    }

    // No chain charges a protocol fee today. If UniswapX switches one on it is at most 5 bps, in the output token or
    // in the input token, and the reactor adds it to the outputs the filler pays.
    function test_fork_fill_ProtocolFeeInInputToken() public {
        address protocol = makeAddr("protocol");
        _setFeeController(WETH, protocol);
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));

        // a quote for the whole input leaves nothing to pay the fee with: the input less the fee is below its price
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        vm.expectRevert(bytes("RF-ITKA-01"));
        executor.fillUniswapX(order, rfqOrder, sig);

        (rfqOrder, sig) = _rfqQuote(USDC, WETH, 3000e6, 0.9995e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(WETH).balanceOf(protocol), 0.0005e18, "protocol fee in WETH");
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");
        assertEq(address(rfq).balance, 100.9995 ether, "rfq got the input less the fee");
        assertEq(IERC20(WETH).balanceOf(address(executor)), 0, "executor weth");
    }

    function test_fork_fill_ProtocolFeeInOutputToken() public {
        address protocol = makeAddr("protocol");
        _setFeeController(USDC, protocol);
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));

        // 5 bps of the 3000 USDC of outputs is 1.5 USDC more for the filler to pay
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        vm.expectRevert(bytes("RF-IMKA-01"));
        executor.fillUniswapX(order, rfqOrder, sig);

        (rfqOrder, sig) = _rfqQuote(USDC, WETH, 3001.5e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(protocol), 1.5e6, "protocol fee in USDC");
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
    }

    // A vault RFQ that keeps its native inventory wrapped behaves differently on both legs: it keeps the WETH it
    // receives and unwraps to pay native out.
    function test_fork_fill_KeepWrappedRFQ_BothDirections() public {
        rfq = new DexalotRFQ(vm.addr(swapSignerKey), owner, WETH, true, ROUTER);
        vm.prank(router.getRoleMember(router.DEFAULT_ADMIN_ROLE(), 0));
        router.setAllowedRFQ(address(rfq), true);
        deal(WETH, address(rfq), 100e18);
        deal(USDC, address(rfq), 1_000_000e6);

        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(WETH).balanceOf(address(rfq)), 101e18, "rfq kept the WETH wrapped");
        assertEq(address(rfq).balance, 0, "rfq holds no native");
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");

        order = _uniswapXOrder(USDC, 3000e6, _outputs(address(0), 0.995 ether, 0.005 ether, 0));
        (rfqOrder, sig) = _rfqQuote(address(0), USDC, 1 ether, 3000e6);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(swapper.balance, 0.995 ether, "swapper native output");
        assertEq(feeRecipient.balance, 0.005 ether, "fee native output");
        assertEq(IERC20(WETH).balanceOf(address(rfq)), 100e18, "rfq unwrapped to pay native");
        assertEq(address(executor).balance, 0, "executor native");
    }

    // The reactor sees the executor contract as the filler, not the bot's EOA, so that is the address an order's
    // exclusivity has to name.
    function test_fork_fill_ExclusiveToExecutor() public {
        exclusiveFiller = address(executor);
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");
    }

    function test_fork_fill_RevertIf_StrictlyExclusiveToAnotherFiller() public {
        exclusiveFiller = makeAddr("otherFiller");
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        vm.expectRevert(abi.encodeWithSignature("NoExclusiveOverride()"));
        executor.fillUniswapX(order, rfqOrder, sig);

        // exclusivity ends after the decay start block, then anyone can fill
        _setL2Block(L2_BLOCK + 1);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 2985e6, "swapper output");
    }

    function test_fork_fill_ExclusiveToAnotherFiller_WithOverride() public {
        // another filler has the order but a non exclusive fill is allowed if it pays 1% more
        exclusiveFiller = makeAddr("otherFiller");
        exclusivityOverrideBps = 100;
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 3000e6, 0, 0));

        // a quote for the order's own amount is short of what the reactor now asks for
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        vm.expectRevert(bytes("RF-IMKA-01"));
        executor.fillUniswapX(order, rfqOrder, sig);

        (rfqOrder, sig) = _rfqQuote(USDC, WETH, 3030e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(USDC).balanceOf(swapper), 50_000e6 + 3030e6, "swapper got the 1% override");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor usdc");
    }

    function test_fork_fill_RevertIf_RFQQuoteExpired() public {
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        // past the quote's 120s, the order is built after so it is still live
        vm.warp(block.timestamp + 121);
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        vm.prank(filler);
        vm.expectRevert(bytes("RF-QE-02"));
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(WETH).balanceOf(swapper), 10e18, "swapper input untouched");
    }

    function test_fork_fill_RevertIf_RFQQuoteReused() public {
        SignedOrder memory order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        (IDexalotRFQ.Order memory rfqOrder, bytes memory sig) = _rfqQuote(USDC, WETH, 3000e6, 1e18);
        vm.prank(filler);
        executor.fillUniswapX(order, rfqOrder, sig);

        // a second, different order can't be filled with the quote the vault already paid out on
        order = _uniswapXOrder(WETH, 1e18, _outputs(USDC, 2985e6, 15e6, 0));
        vm.prank(filler);
        vm.expectRevert(bytes("RF-IN-01"));
        executor.fillUniswapX(order, rfqOrder, sig);
        assertEq(IERC20(WETH).balanceOf(swapper), 9e18, "only the first fill took input");
    }

    // ------------------------------------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------------------------------------

    function _setFeeController(address _feeToken, address _recipient) internal {
        FeeControllerMock controller = new FeeControllerMock(_feeToken, _recipient);
        vm.prank(IReactorFees(REACTOR).owner());
        IReactorFees(REACTOR).setProtocolFeeController(address(controller));
    }

    function _setL2Block(uint256 _block) internal {
        vm.mockCall(ARB_SYS, abi.encodeWithSignature("arbBlockNumber()"), abi.encode(_block));
    }

    /// @dev Swapper output plus an optional fee output in the same token. `_decay` is how much the swapper output
    ///      drops over the 10 blocks after L2_BLOCK, 0 for none.
    function _outputs(
        address _token,
        uint256 _swapperOut,
        uint256 _feeOut,
        uint256 _decay
    ) internal view returns (V3DutchOutput[] memory outputs) {
        outputs = new V3DutchOutput[](_feeOut == 0 ? 1 : 2);
        NonlinearDutchDecay memory noDecay = NonlinearDutchDecay(0, new int256[](0));
        NonlinearDutchDecay memory curve = noDecay;
        if (_decay != 0) {
            int256[] memory amounts = new int256[](1);
            amounts[0] = int256(_decay);
            // relativeBlocks packs uint16 block offsets, one point 10 blocks after the decay start
            curve = NonlinearDutchDecay(10, amounts);
        }
        outputs[0] = V3DutchOutput(_token, _swapperOut, curve, swapper, _swapperOut - _decay, 0);
        if (_feeOut != 0) {
            outputs[1] = V3DutchOutput(_token, _feeOut, noDecay, feeRecipient, _feeOut, 0);
        }
    }

    /// @dev Order signed by the swapper through Permit2 and cosigned, as the UniswapX API would return it
    function _uniswapXOrder(
        address _inToken,
        uint256 _inAmount,
        V3DutchOutput[] memory _outs
    ) internal returns (SignedOrder memory) {
        V3DutchOrder memory order;
        order.info = OrderInfo(REACTOR, swapper, ++orderNonce, block.timestamp + 60, address(0), "");
        order.cosigner = vm.addr(cosignerKey);
        order.startingBaseFee = startingBaseFee;
        order.baseInput = V3DutchInput(_inToken, _inAmount, NonlinearDutchDecay(0, new int256[](0)), _inAmount, 0);
        if (inputRise != 0) {
            // a negative relative amount raises the input, up to maxAmount
            int256[] memory amounts = new int256[](1);
            amounts[0] = -int256(inputRise);
            order.baseInput.curve = NonlinearDutchDecay(10, amounts);
            order.baseInput.maxAmount = _inAmount + inputRise;
        }
        order.baseOutputs = _outs;
        // zeros leave the signed amounts as they are
        order.cosignerData = CosignerData(L2_BLOCK, exclusiveFiller, exclusivityOverrideBps, 0, new uint256[](_outs.length));

        bytes32 orderHash = _hashOrder(order);
        order.cosignature = _sign(
            cosignerKey,
            keccak256(abi.encodePacked(orderHash, block.chainid, abi.encode(order.cosignerData)))
        );
        return SignedOrder(abi.encode(order), _sign(swapperKey, _permitDigest(order, orderHash)));
    }

    function _hashCurve(NonlinearDutchDecay memory _curve) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    keccak256(bytes(NON_LINEAR_DECAY_TYPE)),
                    _curve.relativeBlocks,
                    keccak256(abi.encodePacked(_curve.relativeAmounts))
                )
            );
    }

    function _hashOrder(V3DutchOrder memory _order) internal pure returns (bytes32) {
        bytes32 infoHash = keccak256(
            abi.encode(
                keccak256(bytes(ORDER_INFO_TYPE)),
                _order.info.reactor,
                _order.info.swapper,
                _order.info.nonce,
                _order.info.deadline,
                _order.info.additionalValidationContract,
                keccak256(_order.info.additionalValidationData)
            )
        );
        V3DutchInput memory input = _order.baseInput;
        bytes32 inputHash = keccak256(
            abi.encode(
                keccak256(abi.encodePacked(V3_DUTCH_INPUT_TYPE, NON_LINEAR_DECAY_TYPE)),
                input.token,
                input.startAmount,
                _hashCurve(input.curve),
                input.maxAmount,
                input.adjustmentPerGweiBaseFee
            )
        );
        bytes32[] memory outputHashes = new bytes32[](_order.baseOutputs.length);
        for (uint256 i = 0; i < outputHashes.length; i++) {
            V3DutchOutput memory output = _order.baseOutputs[i];
            outputHashes[i] = keccak256(
                abi.encode(
                    keccak256(abi.encodePacked(V3_DUTCH_OUTPUT_TYPE, NON_LINEAR_DECAY_TYPE)),
                    output.token,
                    output.startAmount,
                    _hashCurve(output.curve),
                    output.recipient,
                    output.minAmount,
                    output.adjustmentPerGweiBaseFee
                )
            );
        }
        return
            keccak256(
                abi.encode(
                    keccak256(
                        abi.encodePacked(
                            V3_DUTCH_ORDER_TYPE,
                            NON_LINEAR_DECAY_TYPE,
                            ORDER_INFO_TYPE,
                            V3_DUTCH_INPUT_TYPE,
                            V3_DUTCH_OUTPUT_TYPE
                        )
                    ),
                    infoHash,
                    _order.cosigner,
                    _order.startingBaseFee,
                    inputHash,
                    keccak256(abi.encodePacked(outputHashes))
                )
            );
    }

    /// @dev Permit2 permitWitnessTransferFrom digest, the witness is the order hash and the spender the reactor
    function _permitDigest(V3DutchOrder memory _order, bytes32 _orderHash) internal view returns (bytes32) {
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                "V3DutchOrder witness)",
                NON_LINEAR_DECAY_TYPE,
                ORDER_INFO_TYPE,
                TOKEN_PERMISSIONS_TYPE,
                V3_DUTCH_INPUT_TYPE,
                V3_DUTCH_ORDER_TYPE,
                V3_DUTCH_OUTPUT_TYPE
            )
        );
        bytes32 permitted = keccak256(
            abi.encode(keccak256(bytes(TOKEN_PERMISSIONS_TYPE)), _order.baseInput.token, _order.baseInput.maxAmount)
        );
        bytes32 structHash = keccak256(
            abi.encode(typeHash, permitted, REACTOR, _order.info.nonce, _order.info.deadline, _orderHash)
        );
        return keccak256(abi.encodePacked("\x19\x01", IPermit2(PERMIT2).DOMAIN_SEPARATOR(), structHash));
    }

    /// @dev RFQ quote with taker and destTrader set to the executor, signed by the stand-in vault's swap signer
    function _rfqQuote(
        address _makerAsset,
        address _takerAsset,
        uint256 _makerAmount,
        uint256 _takerAmount
    ) internal returns (IDexalotRFQ.Order memory order, bytes memory signature) {
        order = IDexalotRFQ.Order({
            nonceAndMeta: (uint256(uint160(address(executor))) << 96) | ++orderNonce,
            expiry: uint128(block.timestamp + 120),
            makerAsset: _makerAsset,
            takerAsset: _takerAsset,
            maker: address(rfq),
            taker: address(executor),
            makerAmount: _makerAmount,
            takerAmount: _takerAmount
        });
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
                RFQ_ORDER_TYPEHASH,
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
        signature = _sign(swapSignerKey, keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash)));
    }

    function _sign(uint256 _key, bytes32 _digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(_key, _digest);
        return abi.encodePacked(r, s, v);
    }
}
