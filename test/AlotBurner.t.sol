// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin-v5/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin-v5/token/ERC20/extensions/ERC20Burnable.sol";

import {AlotBurner} from "contracts/AlotBurner.sol";

contract MockAlot is ERC20, ERC20Burnable {
    constructor() ERC20("Dexalot Token", "ALOT") {
        _mint(msg.sender, 100_000_000e18);
    }
}

contract AlotBurnerTest is Test {
    AlotBurner public burner;
    MockAlot public alot;

    address internal constant ANYONE = address(0xA11CE);

    event Burned(uint256 amount, uint256 newTotalSupply, uint256 cumulativeBurned);

    function setUp() public {
        alot = new MockAlot();
        burner = new AlotBurner(address(alot));
    }

    function test_Constructor_RevertIf_ZeroToken() public {
        vm.expectRevert(bytes("AB-ZADDR-01"));
        new AlotBurner(address(0));
    }

    function test_Constructor_SetsImmutableToken() public view {
        assertEq(address(burner.alot()), address(alot));
        assertEq(burner.VERSION(), bytes32("1.0.0"));
        assertEq(burner.totalBurned(), 0);
    }

    function test_Burn_RevertIf_ZeroBalance() public {
        vm.expectRevert(bytes("AB-ZBAL-01"));
        burner.burn();
    }

    /// @dev The property that matters: burning reduces real ERC20 supply by exactly the balance held
    function testFuzz_Burn_ReducesSupplyExactly(uint256 _amount) public {
        _amount = bound(_amount, 1, alot.totalSupply());
        alot.transfer(address(burner), _amount);

        uint256 supplyBefore = alot.totalSupply();
        vm.prank(ANYONE); // permissionless
        burner.burn();

        assertEq(alot.totalSupply(), supplyBefore - _amount, "supply not reduced by the burned amount");
        assertEq(alot.balanceOf(address(burner)), 0, "burner not emptied");
        assertEq(burner.totalBurned(), _amount);
    }

    /// @dev totalBurned must track the cumulative total across an arbitrary sequence of burns
    function testFuzz_Burn_TotalBurnedAccumulates(uint96[8] calldata _amounts) public {
        uint256 cumulative;
        uint256 supplyStart = alot.totalSupply();

        for (uint256 i = 0; i < _amounts.length; ++i) {
            uint256 amount = bound(uint256(_amounts[i]), 0, 1_000_000e18);
            if (amount == 0) {
                vm.expectRevert(bytes("AB-ZBAL-01"));
                burner.burn();
                continue;
            }
            alot.transfer(address(burner), amount);
            burner.burn();
            cumulative += amount;
            assertEq(burner.totalBurned(), cumulative, "cumulative drifted");
            assertEq(alot.balanceOf(address(burner)), 0, "balance left behind");
        }
        assertEq(alot.totalSupply(), supplyStart - cumulative, "supply and cumulative disagree");
    }

    /// @dev Anyone may call it, so no sender can be privileged or excluded
    function testFuzz_Burn_PermissionlessForAnySender(address _caller, uint96 _amount) public {
        vm.assume(_caller != address(0));
        uint256 amount = bound(uint256(_amount), 1, 1_000_000e18);
        alot.transfer(address(burner), amount);

        uint256 supplyBefore = alot.totalSupply();
        vm.prank(_caller);
        burner.burn();
        assertEq(alot.totalSupply(), supplyBefore - amount);
    }

    /// @dev Burns whatever arrived, never a messaged figure, because bridge fees are taken in transit
    function testFuzz_Burn_IgnoresAnyExpectedAmount(uint96 _sent, uint16 _feeBps) public {
        uint256 sent = bound(uint256(_sent), 1e18, 1_000_000e18);
        uint256 feeBps = bound(uint256(_feeBps), 0, 9999);
        uint256 arrived = sent - (sent * feeBps) / 10000;
        vm.assume(arrived > 0);

        alot.transfer(address(burner), arrived); // only the net amount ever reaches the burner
        uint256 supplyBefore = alot.totalSupply();

        vm.expectEmit(false, false, false, true, address(burner));
        emit Burned(arrived, supplyBefore - arrived, arrived);
        burner.burn();

        assertEq(burner.totalBurned(), arrived, "burned the gross amount instead of what arrived");
    }

    function test_Burn_RejectsNativeCurrency() public {
        vm.deal(ANYONE, 1 ether);
        vm.prank(ANYONE);
        (bool ok, ) = address(burner).call{value: 1 ether}("");
        assertFalse(ok, "burner must not accept native currency");
    }

    /// @dev There is no code path that moves the balance anywhere but into nonexistence
    function testFuzz_Burn_NoCallDataCanMoveTokens(bytes calldata _data) public {
        vm.assume(_data.length >= 4);
        vm.assume(bytes4(_data) != AlotBurner.burn.selector);
        alot.transfer(address(burner), 1000e18);

        vm.prank(ANYONE);
        (bool ok, ) = address(burner).call(_data);
        assertFalse(ok, "unknown selector was accepted");
        assertEq(alot.balanceOf(address(burner)), 1000e18, "balance moved");
    }
}
