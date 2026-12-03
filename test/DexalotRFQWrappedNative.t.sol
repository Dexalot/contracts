// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import {DexalotRFQ} from "contracts/DexalotRFQ.sol";
import "contracts/interfaces/IDexalotRFQ.sol";
import "contracts/mocks/MockToken.sol";

// WBNB / WAVAX style wrapped native: withdraw sends native back with transfer, so only 2300 gas
contract MockWETH9 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 wad) external {
        require(balanceOf[msg.sender] >= wad);
        balanceOf[msg.sender] -= wad;
        payable(msg.sender).transfer(wad);
    }

    function approve(address spender, uint256 wad) external returns (bool) {
        allowance[msg.sender][spender] = wad;
        return true;
    }

    function transfer(address dst, uint256 wad) external returns (bool) {
        return transferFrom(msg.sender, dst, wad);
    }

    function transferFrom(address src, address dst, uint256 wad) public returns (bool) {
        require(balanceOf[src] >= wad);
        if (src != msg.sender) {
            require(allowance[src][msg.sender] >= wad);
            allowance[src][msg.sender] -= wad;
        }
        balanceOf[src] -= wad;
        balanceOf[dst] += wad;
        return true;
    }
}

// A vault holding native (keepWrapped = false) quoting the wrapped token: the RFQ unwraps what it receives and wraps
// what it sends, so the wrapped token's 2300 gas transfer into the RFQ has to clear receive()
contract DexalotRFQWrappedNativeTest is Test {
    DexalotRFQ rfq;
    MockWETH9 wrapped;
    MockToken usdt;

    address owner = address(0xABCD);
    uint256 signerPrivateKey = 0x1234;
    address trader = address(0xBEEF);

    bytes32 private constant ORDER_TYPEHASH = keccak256(
        "Order(uint256 nonceAndMeta,uint128 expiry,address makerAsset,address takerAsset,address maker,address taker,uint256 makerAmount,uint256 takerAmount)"
    );

    function setUp() public {
        wrapped = new MockWETH9();
        usdt = new MockToken("Tether", "USDT", 18);
        rfq = new DexalotRFQ(vm.addr(signerPrivateKey), owner, address(wrapped), false, address(0x1));

        vm.deal(address(rfq), 10 ether);
        usdt.mint(address(rfq), 10_000e18);

        vm.deal(trader, 10 ether);
        usdt.mint(trader, 10_000e18);
    }

    function test_simpleSwap_SellWrapped_UnwrapsIntoRFQ() public {
        vm.startPrank(trader);
        wrapped.deposit{value: 2 ether}();
        wrapped.approve(address(rfq), 2 ether);
        rfq.simpleSwap(
            _order(address(usdt), address(wrapped), 1_400e18, 2 ether),
            _sign(_order(address(usdt), address(wrapped), 1_400e18, 2 ether))
        );
        vm.stopPrank();

        assertEq(address(rfq).balance, 12 ether, "RFQ should hold the unwrapped native");
        assertEq(wrapped.balanceOf(address(rfq)), 0, "RFQ should hold no wrapped");
        assertEq(usdt.balanceOf(trader), 11_400e18);
    }

    function test_simpleSwap_BuyWrapped_WrapsFromRFQNative() public {
        vm.startPrank(trader);
        usdt.approve(address(rfq), 700e18);
        rfq.simpleSwap(
            _order(address(wrapped), address(usdt), 1 ether, 700e18),
            _sign(_order(address(wrapped), address(usdt), 1 ether, 700e18))
        );
        vm.stopPrank();

        assertEq(address(rfq).balance, 9 ether);
        assertEq(wrapped.balanceOf(trader), 1 ether);
    }

    function test_intentSwap_BuyWrapped_WrapsOnlyTheCappedAmount() public {
        // quoted up to 1 wrapped for 700 USDT, the taker takes 0.9: the other 0.1 stays in the RFQ as native
        vm.startPrank(trader);
        usdt.approve(address(rfq), 700e18);
        rfq.intentSwap(
            _order(address(wrapped), address(usdt), 1 ether, 700e18),
            _sign(_order(address(wrapped), address(usdt), 1 ether, 700e18)),
            0.9 ether,
            700e18
        );
        vm.stopPrank();

        assertEq(address(rfq).balance, 9.1 ether, "RFQ kept the uncapped native");
        assertEq(wrapped.balanceOf(trader), 0.9 ether);
        assertEq(usdt.balanceOf(address(rfq)), 10_700e18, "RFQ took the full takerAmount");
    }

    function test_intentSwap_RevertIf_AboveQuotedMakerAmount() public {
        IDexalotRFQ.Order memory order = _order(address(wrapped), address(usdt), 1 ether, 700e18);
        bytes memory signature = _sign(order);
        vm.startPrank(trader);
        usdt.approve(address(rfq), 700e18);
        vm.expectRevert("RF-IMKA-01");
        rfq.intentSwap(order, signature, 1 ether + 1, 700e18);
        vm.stopPrank();
    }

    function test_intentSwap_TakerPaysMoreThanQuoted_SurplusStaysInRFQ() public {
        // quoted 1 wrapped for 700 USDT, the taker owes onwards exactly 1 and has 701 to pay: all 701 go to the RFQ
        vm.startPrank(trader);
        usdt.approve(address(rfq), 701e18);
        rfq.intentSwap(
            _order(address(wrapped), address(usdt), 1 ether, 700e18),
            _sign(_order(address(wrapped), address(usdt), 1 ether, 700e18)),
            1 ether,
            701e18
        );
        vm.stopPrank();

        assertEq(wrapped.balanceOf(trader), 1 ether);
        assertEq(usdt.balanceOf(address(rfq)), 10_701e18, "RFQ took all the taker paid");
    }

    function test_intentSwap_RevertIf_BelowQuotedPrice() public {
        IDexalotRFQ.Order memory order = _order(address(wrapped), address(usdt), 1 ether, 700e18);
        bytes memory signature = _sign(order);
        vm.startPrank(trader);
        usdt.approve(address(rfq), 700e18);
        // 0.9 wrapped needs at least 630 USDT at the quoted price
        vm.expectRevert("RF-ITKA-01");
        rfq.intentSwap(order, signature, 0.9 ether, 630e18 - 1);
        // exactly the quoted price is fine
        rfq.intentSwap(order, signature, 0.9 ether, 630e18);
        vm.stopPrank();
        assertEq(wrapped.balanceOf(trader), 0.9 ether);
    }

    function test_receive_RevertIf_NotWrappedOrRebalancer() public {
        vm.prank(trader);
        (bool success,) = address(rfq).call{value: 1 ether}("");
        assertFalse(success);
    }

    function _order(address makerAsset, address takerAsset, uint256 makerAmount, uint256 takerAmount)
        internal
        view
        returns (IDexalotRFQ.Order memory)
    {
        return IDexalotRFQ.Order({
            nonceAndMeta: (uint256(uint160(trader)) << 96) | 1,
            expiry: uint128(block.timestamp + 120),
            makerAsset: makerAsset,
            takerAsset: takerAsset,
            maker: address(rfq),
            taker: trader,
            makerAmount: makerAmount,
            takerAmount: takerAmount
        });
    }

    function _sign(IDexalotRFQ.Order memory order) internal view returns (bytes memory) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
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
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerPrivateKey, keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash)));
        return abi.encodePacked(r, s, v);
    }
}
