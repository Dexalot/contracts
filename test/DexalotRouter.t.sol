// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin-v5/proxy/ERC1967/ERC1967Proxy.sol";
import {DexalotRouter} from "contracts/DexalotRouter.sol";
import {DexalotRFQ} from "contracts/DexalotRFQ.sol";
import "contracts/interfaces/IDexalotRFQ.sol";
import "contracts/mocks/MockToken.sol";

// interface IDexalotRFQ is IMainnetRFQ {
//     function initialize(address _swapSigner) external;

//     function setTrustedForwarder(address _trustedForwarder) external;

//     function hasRole(bytes32 role, address account) external view returns (bool);

//     struct Order {
//         uint256 nonceAndMeta;
//         uint128 expiry;
//         address makerAsset;
//         address takerAsset;
//         address maker;
//         address taker;
//         uint256 makerAmount;
//         uint256 takerAmount;
//     }
// }

contract DexalotRouterTest is Test {
    DexalotRouter router;
    DexalotRFQ rfq;

    address owner = address(0xABCD);
    uint256 signerPrivateKey = 0x1234;
    address swapSigner;
    address trader1 = address(0xBEEF);

    MockToken mockUSDC;
    MockToken mockALOT;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ORDER_TYPEHASH =
        keccak256(
            "Order(uint256 nonceAndMeta,uint128 expiry,address makerAsset,address takerAsset,address maker,address taker,uint256 makerAmount,uint256 takerAmount)"
        );
    // partialSwap(tuple,bytes,uint256) -> keccak256("partialSwap((uint256,uint128,address,address,address,address,uint256,uint256),bytes,uint256)")
    bytes4 private constant PARTIAL_SWAP_SELECTOR = 0x944bda00;
    // simpleSwap(tuple,bytes) -> keccak256("simpleSwap((uint256,uint128,address,address,address,address,uint256,uint256),bytes)")
    bytes4 private constant SIMPLE_SWAP_SELECTOR = 0x6c75d6f5;
    bytes4 private constant INTENT_SWAP_SELECTOR = 0x8c0dc6ac;

    bytes private constant NOT_ADMIN_ROLE =
        "AccessControlUnauthorizedAccount(0x000000000000000000000000000000000000bEEF, 0x0000000000000000000000000000000000000000000000000000000000000000)";

    function setUp() public {
        vm.startPrank(owner);
        DexalotRouter impl = new DexalotRouter();
        bytes memory initData = abi.encodeWithSelector(DexalotRouter.initialize.selector, owner);
        ERC1967Proxy proxy = new ERC1967Proxy(address(impl), initData);
        router = DexalotRouter(payable(address(proxy)));

        swapSigner = vm.addr(signerPrivateKey);
        rfq = new DexalotRFQ(swapSigner, owner, address(0), false, address(router));

        router.setAllowedRFQ(address(rfq), true);

        mockUSDC = new MockToken("USD Coin", "USDC", 6);
        mockALOT = new MockToken("Dexalot Token", "ALOT", 18);

        mockUSDC.mint(address(rfq), 1000e6);
        mockALOT.mint(address(rfq), 1000e18);

        mockUSDC.mint(trader1, 1000e6);
        mockALOT.mint(trader1, 1000e18);
        vm.deal(address(rfq), 10 ether);
        vm.deal(trader1, 10 ether);
        vm.stopPrank();
    }

    function test_setAllowedRFQ_Addition() public {
        vm.expectEmit();
        emit DexalotRouter.AllowedRFQUpdated(address(rfq), true);

        vm.prank(owner);
        router.setAllowedRFQ(address(rfq), true);

        assertTrue(router.isAllowedRFQ(address(rfq)));
    }

    function test_setAllowedRFQ_Removal() public {
        vm.expectEmit();
        emit DexalotRouter.AllowedRFQUpdated(address(rfq), false);

        vm.prank(owner);
        router.setAllowedRFQ(address(rfq), false);

        assertFalse(router.isAllowedRFQ(address(rfq)));
    }

    function test_setAllowedRFQ_RevertIf_CallerIsNotAdmin() public {
        vm.prank(trader1);
        vm.expectRevert(NOT_ADMIN_ROLE);
        router.setAllowedRFQ(address(rfq), false);
    }

    function test_setAllowedRFQ_RevertIf_ZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert("DR-SAZ-01");
        router.setAllowedRFQ(address(0), false);
    }

    function test_retrieveToken_RevertIf_CallerIsNotAdmin() public {
        vm.startPrank(trader1);
        uint256 amount = 100e6;
        mockUSDC.transfer(address(router), amount);
        vm.expectRevert(NOT_ADMIN_ROLE);
        router.retrieveToken(address(mockUSDC), amount);
        vm.stopPrank();
    }

    function test_retrieveToken_ERC20(uint256 retrievalAmount) public {
        uint256 inputAmount = 100e6;
        vm.assume(retrievalAmount <= inputAmount);
        vm.prank(trader1);
        mockUSDC.transfer(address(router), inputAmount);

        vm.prank(owner);
        router.retrieveToken(address(mockUSDC), retrievalAmount);
        assertEq(mockUSDC.balanceOf(owner), retrievalAmount);
        assertEq(mockUSDC.balanceOf(address(router)), inputAmount - retrievalAmount);
    }

    // function test_retrieveToken_Native(uint256 retrievalAmount) public {
    //     uint256 inputAmount = 1 ether;
    //     vm.assume(retrievalAmount <= inputAmount);
    //     vm.prank(trader1);
    //     (bool success, ) = address(router).call{value: inputAmount}("");
    //     require(success, "Failed to send native to router");

    //     uint256 ownerBalanceBefore = owner.balance;
    //     vm.prank(owner);
    //     router.retrieveToken(address(0), retrievalAmount);
    //     assertEq(owner.balance, ownerBalanceBefore + retrievalAmount);
    //     assertEq(address(router).balance, inputAmount - retrievalAmount);
    // }

    function test_retrieveToken_RevertIf_InsufficientNative(uint256 amount) public {
        vm.assume(amount > 0);
        vm.prank(owner);
        vm.expectRevert("DR-TF-01");
        router.retrieveToken(address(0), amount);
    }

    function test_retrieveToken_RevertIf_InsufficientERC20(uint256 amount) public {
        vm.assume(amount > 1000e6);
        vm.prank(owner);
        vm.expectRevert("ERC20: transfer amount exceeds balance");
        router.retrieveToken(address(mockUSDC), amount);
    }

    function test_fallback_RevertIf_InvalidFunctionSelector(bytes4 selector) public {
        vm.assume(
            selector != PARTIAL_SWAP_SELECTOR && selector != SIMPLE_SWAP_SELECTOR && selector != INTENT_SWAP_SELECTOR
        );
        vm.expectRevert("DR-FSNW-01");
        (bool success, ) = address(router).call(abi.encode(bytes28(0), selector));
        require(success);
    }

    function test_simpleSwap_ERC20ToERC20(uint256 makerAmount, uint256 takerAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1000e18);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderAlotBefore = mockALOT.balanceOf(trader1);
        uint256 rfqAlotBefore = mockALOT.balanceOf(address(rfq));

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), takerAmount);
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(SIMPLE_SWAP_SELECTOR, order, signature)
        );
        require(success);
        vm.stopPrank();

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - takerAmount, "Trader USDC balance incorrect");
        assertEq(mockALOT.balanceOf(trader1), traderAlotBefore + makerAmount, "Trader ALOT balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + takerAmount, "RFQ USDC balance incorrect");
        assertEq(mockALOT.balanceOf(address(rfq)), rfqAlotBefore - makerAmount, "RFQ ALOT balance incorrect");
    }

    /// @dev Only the router is believed about the sender: anyone else appending an address to the calldata is ignored
    function test_simpleSwap_RevertIf_SenderAppendedByNonForwarder() public {
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            10e18,
            10e6,
            trader1,
            trader1
        );
        address attacker = address(0xBAD);
        bytes memory data = abi.encodePacked(abi.encodeWithSelector(SIMPLE_SWAP_SELECTOR, order, signature), trader1);

        vm.prank(attacker);
        (bool success, bytes memory returnData) = address(rfq).call(data);
        assertFalse(success);
        assertEq(returnData, abi.encodeWithSignature("Error(string)", "RF-IMS-01"));
    }

    function test_simpleSwap_ERC20ToNative(uint256 makerAmount, uint256 takerAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1 ether);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(0),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderNativeBefore = trader1.balance;
        uint256 rfqNativeBefore = address(rfq).balance;

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), takerAmount);
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(SIMPLE_SWAP_SELECTOR, order, signature)
        );
        require(success);
        vm.stopPrank();

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - takerAmount, "Trader USDC balance incorrect");
        assertEq(trader1.balance, traderNativeBefore + makerAmount, "Trader native balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + takerAmount, "RFQ USDC balance incorrect");
        assertEq(address(rfq).balance, rfqNativeBefore - makerAmount, "RFQ native balance incorrect");
    }

    function test_simpleSwap_NativeToERC20(uint256 makerAmount, uint256 takerAmount, uint256 nativeOffset) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1000e6);
        vm.assume(takerAmount > 0 && takerAmount <= 1 ether);
        vm.assume(nativeOffset <= 1 ether);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockUSDC),
            address(0),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderNativeBefore = trader1.balance;
        uint256 rfqNativeBefore = address(rfq).balance;

        // Execute swap via router fallback
        vm.startPrank(trader1);
        (bool success, ) = address(router).call{value: takerAmount + nativeOffset}(
            abi.encodeWithSelector(SIMPLE_SWAP_SELECTOR, order, signature)
        );
        require(success);
        vm.stopPrank();

        assertEq(trader1.balance, traderNativeBefore - takerAmount, "Trader native balance incorrect");
        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore + makerAmount, "Trader USDC balance incorrect");
        assertEq(address(rfq).balance, rfqNativeBefore + takerAmount, "RFQ native balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore - makerAmount, "RFQ USDC balance incorrect");
    }

    function test_partialSwap_ERC20ToERC20(uint256 makerAmount, uint256 takerAmount, uint256 partialAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1000e18);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        vm.assume(partialAmount > 0 && partialAmount <= takerAmount);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderAlotBefore = mockALOT.balanceOf(trader1);
        uint256 rfqAlotBefore = mockALOT.balanceOf(address(rfq));

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), partialAmount);
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(PARTIAL_SWAP_SELECTOR, order, signature, partialAmount)
        );
        require(success);
        vm.stopPrank();

        uint256 adjustedMakerAmount = (makerAmount * partialAmount) / takerAmount;

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - partialAmount, "Trader USDC balance incorrect");
        assertEq(mockALOT.balanceOf(trader1), traderAlotBefore + adjustedMakerAmount, "Trader ALOT balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + partialAmount, "RFQ USDC balance incorrect");
        assertEq(mockALOT.balanceOf(address(rfq)), rfqAlotBefore - adjustedMakerAmount, "RFQ ALOT balance incorrect");
    }

    function test_partialSwap_ERC20ToNative(uint256 makerAmount, uint256 takerAmount, uint256 partialAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1 ether);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        vm.assume(partialAmount > 0 && partialAmount <= takerAmount);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(0),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderNativeBefore = trader1.balance;
        uint256 rfqNativeBefore = address(rfq).balance;

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), partialAmount);
        (bool success, ) = address(router).call(
            abi.encodeWithSelector(PARTIAL_SWAP_SELECTOR, order, signature, partialAmount)
        );
        require(success);
        vm.stopPrank();

        uint256 adjustedMakerAmount = (makerAmount * partialAmount) / takerAmount;

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - partialAmount, "Trader USDC balance incorrect");
        assertEq(trader1.balance, traderNativeBefore + adjustedMakerAmount, "Trader native balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + partialAmount, "RFQ USDC balance incorrect");
        assertEq(address(rfq).balance, rfqNativeBefore - adjustedMakerAmount, "RFQ native balance incorrect");
    }

    function test_partialSwap_NativeToERC20(uint256 makerAmount, uint256 takerAmount, uint256 partialAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1000e6);
        vm.assume(takerAmount > 0 && takerAmount <= 1 ether);
        vm.assume(partialAmount > 0 && partialAmount <= takerAmount);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockUSDC),
            address(0),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderNativeBefore = trader1.balance;
        uint256 rfqNativeBefore = address(rfq).balance;

        // Execute swap via router fallback
        vm.startPrank(trader1);
        (bool success, ) = address(router).call{value: partialAmount}(
            abi.encodeWithSelector(PARTIAL_SWAP_SELECTOR, order, signature, partialAmount)
        );
        require(success);
        vm.stopPrank();

        uint256 adjustedMakerAmount = (makerAmount * partialAmount) / takerAmount;

        assertEq(trader1.balance, traderNativeBefore - partialAmount, "Trader native balance incorrect");
        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore + adjustedMakerAmount, "Trader USDC balance incorrect");
        assertEq(address(rfq).balance, rfqNativeBefore + partialAmount, "RFQ native balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore - adjustedMakerAmount, "RFQ USDC balance incorrect");
    }

    function test_intentSwap_ERC20ToERC20(uint256 makerAmount, uint256 takerAmount, uint256 cappedAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1000e18);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        cappedAmount = bound(cappedAmount, 0, makerAmount);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderAlotBefore = mockALOT.balanceOf(trader1);
        uint256 rfqAlotBefore = mockALOT.balanceOf(address(rfq));

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), takerAmount);
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(INTENT_SWAP_SELECTOR, order, signature, cappedAmount, takerAmount)
        );
        require(success);
        vm.stopPrank();

        // the full quoted takerAmount is paid, only the capped makerAmount leaves the RFQ
        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - takerAmount, "Trader USDC balance incorrect");
        assertEq(mockALOT.balanceOf(trader1), traderAlotBefore + cappedAmount, "Trader ALOT balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + takerAmount, "RFQ USDC balance incorrect");
        assertEq(mockALOT.balanceOf(address(rfq)), rfqAlotBefore - cappedAmount, "RFQ ALOT balance incorrect");
    }

    function test_intentSwap_ERC20ToNative(uint256 makerAmount, uint256 takerAmount, uint256 cappedAmount) public {
        vm.assume(makerAmount > 0 && makerAmount <= 1 ether);
        vm.assume(takerAmount > 0 && takerAmount <= 1000e6);
        cappedAmount = bound(cappedAmount, 0, makerAmount);
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(0),
            address(mockUSDC),
            makerAmount,
            takerAmount,
            trader1,
            trader1
        );

        uint256 traderNativeBefore = trader1.balance;
        uint256 rfqNativeBefore = address(rfq).balance;
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));

        // Execute swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), takerAmount);
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(INTENT_SWAP_SELECTOR, order, signature, cappedAmount, takerAmount)
        );
        require(success);
        vm.stopPrank();

        assertEq(trader1.balance, traderNativeBefore + cappedAmount, "Trader native balance incorrect");
        assertEq(address(rfq).balance, rfqNativeBefore - cappedAmount, "RFQ native balance incorrect");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + takerAmount, "RFQ USDC balance incorrect");
    }

    function test_intentSwap_RevertIf_AboveQuotedMakerAmount() public {
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            100e18,
            10e6,
            trader1,
            trader1
        );

        vm.startPrank(trader1);
        mockUSDC.approve(address(router), 10e6);
        vm.expectRevert("RF-IMKA-01");
        (bool success, ) = address(router).call{value: 0}(
            abi.encodeWithSelector(INTENT_SWAP_SELECTOR, order, signature, 100e18 + 1, 10e6)
        );
        success;
        vm.stopPrank();
    }

    function test_intentSwap_PullsExactlyTheTakerAmountPassed() public {
        // quoted 100 ALOT for 10 USDC, the taker passes 12 USDC for the full 100: the router must pull 12, not the
        // quoted 10, since the RFQ records the 12 without pulling forwarded tokens itself
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            100e18,
            10e6,
            trader1,
            trader1
        );
        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderAlotBefore = mockALOT.balanceOf(trader1);

        vm.startPrank(trader1);
        mockUSDC.approve(address(router), 12e6);
        (bool success, ) = address(router).call(
            abi.encodeWithSelector(INTENT_SWAP_SELECTOR, order, signature, 100e18, 12e6)
        );
        require(success);
        vm.stopPrank();

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore - 12e6, "Trader paid the amount passed");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore + 12e6, "RFQ received the amount passed");
        assertEq(mockALOT.balanceOf(trader1), traderAlotBefore + 100e18, "Trader took the quoted maker amount");
    }

    function test_intentSwap_RevertIf_BelowQuotedPrice() public {
        (IDexalotRFQ.Order memory order, bytes memory signature) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            100e18,
            10e6,
            trader1,
            trader1
        );
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), 10e6);
        // 50 ALOT needs at least 5 USDC at the quoted price
        vm.expectRevert("RF-ITKA-01");
        (bool success, ) = address(router).call(
            abi.encodeWithSelector(INTENT_SWAP_SELECTOR, order, signature, 50e18, 5e6 - 1)
        );
        success;
        vm.stopPrank();
    }

    function test_multiPartialSwap_ERC20ToERC20ToERC20() public {
        // This test simulates a multi-hop swap where the user first does a partial swap from ALOT to USDC, then uses the received USDC to do another swap to a different token (not implemented here for simplicity)
        uint256 makerAmount1 = 500e18;
        uint256 takerAmount1 = 500e6;
        uint256 partialAmount1 = 250e6; // User only wants to swap half of the USDC

        (IDexalotRFQ.Order memory order1, bytes memory signature1) = _getSignedOrder(
            address(mockALOT),
            address(mockUSDC),
            makerAmount1,
            takerAmount1,
            trader1,
            address(router)
        );
        (IDexalotRFQ.Order memory order2, bytes memory signature2) = _getSignedOrder(
            address(mockUSDC),
            address(mockALOT),
            250e6, // This would be the amount received from the first swap
            250e18, // Assume a 1:1 price for simplicity
            trader1,
            trader1
        );

        uint256 traderUsdcBefore = mockUSDC.balanceOf(trader1);
        uint256 rfqUsdcBefore = mockUSDC.balanceOf(address(rfq));
        uint256 traderAlotBefore = mockALOT.balanceOf(trader1);
        uint256 rfqAlotBefore = mockALOT.balanceOf(address(rfq));

        // Execute first partial swap via router fallback
        vm.startPrank(trader1);
        mockUSDC.approve(address(router), partialAmount1);
        router.multiPartialSwap(order1, signature1, partialAmount1, order2, signature2);
        vm.stopPrank();

        uint256 adjustedMakerAmount1 = (makerAmount1 * partialAmount1) / takerAmount1;

        assertEq(mockUSDC.balanceOf(trader1), traderUsdcBefore, "Trader USDC balance incorrect after first swap");
        assertEq(mockALOT.balanceOf(trader1), traderAlotBefore, "Trader ALOT balance incorrect after first swap");
        assertEq(mockUSDC.balanceOf(address(rfq)), rfqUsdcBefore, "RFQ USDC balance incorrect after first swap");
        assertEq(mockALOT.balanceOf(address(rfq)), rfqAlotBefore, "RFQ ALOT balance incorrect after first swap");

        // Here we would execute the second swap using the received USDC (not implemented for simplicity)
    }

    /// @dev Helper to create a signed EIP-712 order.
    function _getSignedOrder(
        address makerAsset,
        address takerAsset,
        uint256 makerAmount,
        uint256 takerAmount,
        address taker,
        address destTrader
    ) internal view returns (IDexalotRFQ.Order memory order, bytes memory signature) {
        uint256 nonce = 100;
        uint256 nonceAndMeta = (uint256(uint160(destTrader)) << 96) | nonce;

        order = IDexalotRFQ.Order({
            nonceAndMeta: nonceAndMeta,
            expiry: uint128(block.timestamp + 120),
            makerAsset: makerAsset,
            takerAsset: takerAsset,
            maker: address(rfq),
            taker: taker,
            makerAmount: makerAmount,
            takerAmount: takerAmount
        });

        signature = _signOrder(order, signerPrivateKey);
    }

    /// @dev Internal function to compute the digest and sign an order.
    function _signOrder(IDexalotRFQ.Order memory order, uint256 privateKey) internal view returns (bytes memory) {
        bytes32 domainSeparator = _getDomainSeparator();
        bytes32 structHash = _hashOrder(order);
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Computes the EIP712 domain separator.
    function _getDomainSeparator() internal view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    EIP712_DOMAIN_TYPEHASH,
                    keccak256(bytes("Dexalot")),
                    keccak256(bytes("2")),
                    block.chainid,
                    address(rfq)
                )
            );
    }

    /// @dev Computes the hash of the Order struct.
    function _hashOrder(IDexalotRFQ.Order memory order) internal pure returns (bytes32) {
        return
            keccak256(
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
    }
}
