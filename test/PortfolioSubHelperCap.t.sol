// SPDX-License-Identifier: MIT
pragma solidity 0.8.17;

import {Test} from "forge-std/Test.sol";

import {PortfolioSubHelper} from "contracts/PortfolioSubHelper.sol";
import {UtilsLibrary} from "contracts/library/UtilsLibrary.sol";

/**
 * @dev Fuzzes the taker fee cap resolution in getRates. The cap only ever matters through the value
 * it returns, and PortfolioSub turns that rate into an amount with UtilsLibrary.getFee, which is
 * monotonic in the rate. So collectorRate <= taker is the single property that keeps the collector's
 * cut inside the fee it comes out of, and keeps the subtraction in safeIncrease underflow free.
 * Pinned here rather than in the hardhat tests because it has to hold for every input, not a handful.
 */
contract PortfolioSubHelperCapTest is Test {
    PortfolioSubHelper public helper;

    address internal constant MAKER = address(0xAA11);
    address internal constant TAKER = address(0xBB22);
    bytes32 internal constant PAIR = bytes32("AVAX/USDC");
    uint32 internal constant TENK = 100000;

    function setUp() public {
        helper = new PortfolioSubHelper();
        helper.initialize();
    }

    function _rates(uint256 _makerRate, uint256 _takerRate) internal view returns (uint256, uint256, address, uint32) {
        return helper.getRates(MAKER, TAKER, PAIR, _makerRate, _takerRate);
    }

    /// @dev The core invariant. Whatever the cap and whatever the taker rate resolves to, the
    /// collector's rate never exceeds the taker's, so its cut never exceeds the fee.
    function testFuzz_CollectorRateNeverExceedsTakerRate(uint32 _cap, uint8 _makerBps, uint8 _takerBps) public {
        uint32 cap = uint32(bound(uint256(_cap), 0, TENK));
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, address collector, uint32 collectorRate) = _rates(_makerBps, _takerBps);

        assertLe(collectorRate, taker, "collector rate exceeded the taker rate");
        assertLe(collectorRate, cap, "collector rate exceeded its own cap");
        if (collectorRate > 0) {
            assertEq(collector, MAKER, "rate returned without a collector");
        } else {
            assertEq(collector, address(0), "collector returned without a rate");
        }
    }

    /// @dev Below the taker rate the cap binds exactly, at or above it the taker rate binds
    function testFuzz_CapResolvesToTheMinimum(uint32 _cap, uint8 _takerBps) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        vm.assume(_takerBps > 0);
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, , uint32 collectorRate) = _rates(20, _takerBps);
        assertEq(collectorRate, cap < taker ? cap : taker, "not min(cap, takerRate)");
    }

    /// @dev getRates is external and takes the rates as arguments, so a caller can pass a taker rate
    /// far larger than any tradepair would. The uint32 cast must never truncate: it is only reached
    /// when cap >= takerRate, and cap is itself a uint32, so takerRate fits by construction.
    function testFuzz_CastNeverTruncates(uint32 _cap, uint256 _takerRate) public {
        uint32 cap = uint32(bound(uint256(_cap), 0, TENK));
        // getRates multiplies the rate by 10, so keep the input clear of that overflow
        uint256 takerRate = bound(_takerRate, 0, type(uint256).max / 10);
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, , uint32 collectorRate) = _rates(0, takerRate);
        assertLe(collectorRate, taker, "cast truncated into a rate above the taker rate");
    }

    /// @dev A zero taker rate leaves no fee to share, so no collector is designated
    function testFuzz_NoCollectorWhenTakerPaysNothing(uint32 _cap) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, address collector, uint32 collectorRate) = _rates(20, 0);
        assertEq(taker, 0);
        assertEq(collector, address(0));
        assertEq(collectorRate, 0);
    }

    /// @dev An admin taker pays no fee at all, so the cap must not conjure one
    function testFuzz_AdminTakerLeavesNothingToCap(uint32 _cap, uint8 _takerBps) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        helper.setTakerFeeCap(PAIR, MAKER, cap);
        helper.addAdminAccountForRates(TAKER, "admin taker");

        (, uint256 taker, address collector, uint32 collectorRate) = _rates(20, _takerBps);
        assertEq(taker, 0);
        assertEq(collector, address(0));
        assertEq(collectorRate, 0);
    }

    /// @dev A volume rebate lowers the taker rate, and the cap has to follow it down
    function testFuzz_CapFollowsRebatedTakerRate(uint32 _cap, uint8 _rebate) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        uint8 rebate = uint8(bound(uint256(_rebate), 1, 99));
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        address[] memory who = new address[](1);
        uint8[] memory makerRebates = new uint8[](1);
        uint8[] memory takerRebates = new uint8[](1);
        who[0] = TAKER;
        takerRebates[0] = rebate;
        helper.addVolumeBasedRebates(who, makerRebates, takerRebates);

        (, uint256 taker, , uint32 collectorRate) = _rates(20, 30);
        assertLe(collectorRate, taker, "cap did not follow the rebated taker rate");
    }

    /// @dev A preferential override on the taker likewise moves the ceiling
    function testFuzz_CapFollowsOverriddenTakerRate(uint32 _cap, uint8 _override) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        uint8 overrideRate = uint8(bound(uint256(_override), 0, 254)); // 255 means "use the default"
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        bytes32[] memory pairs = new bytes32[](1);
        uint8[] memory makerRates = new uint8[](1);
        uint8[] memory takerRates = new uint8[](1);
        pairs[0] = PAIR;
        makerRates[0] = 255;
        takerRates[0] = overrideRate;
        helper.addToRateOverrides(TAKER, "mm", pairs, makerRates, takerRates);

        (, uint256 taker, , uint32 collectorRate) = _rates(20, 30);
        assertLe(collectorRate, taker, "cap did not follow the overridden taker rate");
    }

    /// @dev The cap is per (pair, maker) and must not leak across either key
    function testFuzz_CapIsScopedToPairAndMaker(uint32 _cap, bytes32 _otherPair, address _otherMaker) public {
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        vm.assume(_otherPair != PAIR);
        vm.assume(_otherMaker != MAKER && _otherMaker != address(0));
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, , address collector, uint32 rate) = helper.getRates(MAKER, TAKER, _otherPair, 20, 30);
        assertEq(collector, address(0), "cap leaked to another pair");
        assertEq(rate, 0);

        (, , collector, rate) = helper.getRates(_otherMaker, TAKER, PAIR, 20, 30);
        assertEq(collector, address(0), "cap leaked to another maker");
        assertEq(rate, 0);
    }

    function testFuzz_SetTakerFeeCap_RejectsAboveTenk(uint32 _cap) public {
        vm.assume(_cap > TENK);
        vm.expectRevert(bytes("P-BPSH-01"));
        helper.setTakerFeeCap(PAIR, MAKER, _cap);
    }

    function test_SetTakerFeeCap_RejectsZeroAddress() public {
        vm.expectRevert(bytes("P-ZADDR-01"));
        helper.setTakerFeeCap(PAIR, address(0), 100);
    }

    /// @dev The rate invariant only pays off if it survives the conversion to an amount. getFee
    /// floors a rounded down fee up to 1 atomic unit, so on a dust fill both the taker fee and the
    /// collector's cut land on 1 rather than the collector's cut landing under it. Anything above
    /// the taker fee would underflow the feeAddress remainder in PortfolioSub.safeIncrease.
    function testFuzz_CollectorAmountNeverExceedsTakerFee(uint32 _cap, uint8 _takerBps, uint256 _notional) public {
        uint32 cap = uint32(bound(uint256(_cap), 0, TENK));
        // keep the multiplication in getFee clear of overflow
        uint256 notional = bound(_notional, 1, type(uint256).max / TENK);
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, , uint32 collectorRate) = _rates(20, _takerBps);

        uint256 takerFee = UtilsLibrary.getFee(notional, taker);
        // PortfolioSub splits the charged fee by rate rather than running the share through getFee
        uint256 collectorAmount = taker > 0 ? (takerFee * collectorRate) / taker : 0;

        assertLe(collectorAmount, takerFee, "collector cut exceeded the fee it comes out of");
    }

    /// @dev The tightest case for the floor above: a one atomic unit fill. The taker still owes a
    /// whole unit because getFee floors it, but the collector's share of that unit is a fraction, so
    /// it truncates to nothing and the whole unit falls to feeAddress. Flooring the collector too
    /// would hand it the entire fee and put its realised rate far above its cap.
    function testFuzz_DustFillLeavesTheUnitWithFeeAddress(uint32 _cap, uint8 _takerBps) public {
        uint256 takerBps = bound(uint256(_takerBps), 1, 255);
        // a cap at or above the taker rate resolves to the taker rate and hands over the whole fee,
        // which is a separate case, so keep this one strictly below it
        uint32 cap = uint32(bound(uint256(_cap), 1, takerBps * 10 - 1));
        helper.setTakerFeeCap(PAIR, MAKER, cap);

        (, uint256 taker, , uint32 collectorRate) = _rates(20, takerBps);

        uint256 takerFee = UtilsLibrary.getFee(1, taker);
        assertEq(takerFee, 1, "taker fee was not floored to one unit");
        assertEq((takerFee * collectorRate) / taker, 0, "collector took a share of a single atomic unit");
    }

    /// @dev Setting a cap must not disturb the maker or taker rates themselves
    function testFuzz_CapDoesNotDisturbRates(uint32 _cap, uint8 _makerBps, uint8 _takerBps) public {
        uint32 cap = uint32(bound(uint256(_cap), 0, TENK));
        (uint256 makerBefore, uint256 takerBefore, , ) = _rates(_makerBps, _takerBps);
        helper.setTakerFeeCap(PAIR, MAKER, cap);
        (uint256 makerAfter, uint256 takerAfter, , ) = _rates(_makerBps, _takerBps);

        assertEq(makerAfter, makerBefore, "maker rate moved");
        assertEq(takerAfter, takerBefore, "taker rate moved");
    }
}
