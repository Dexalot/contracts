// SPDX-License-Identifier: MIT
pragma solidity 0.8.17;

import {Test} from "forge-std/Test.sol";

import {PortfolioSubHelper} from "contracts/PortfolioSubHelper.sol";
import {UtilsLibrary} from "contracts/library/UtilsLibrary.sol";

/**
 * @dev Pins the taker fee cap against the atomic unit floor on small fills.
 *
 * The cap is a waterfall: the collector earns min(cap, takerRate) out of the taker fee and feeAddress
 * keeps whatever is left. UtilsLibrary.getFee floors any positive but sub unit fee to 1 atomic unit,
 * which is correct for what the taker owes, it stops an order being split into slivers that pay
 * nothing. It is wrong for the collector's share of that fee: paying a whole unit for a fractional
 * entitlement puts the collector's realised rate above the cap configured for it, by more the
 * smaller the fill. So the share truncates and the remainder falls to feeAddress.
 */
contract TakerFeeCapDustTest is Test {
    PortfolioSubHelper public helper;

    address internal constant MAKER = address(0xAA11);
    address internal constant TAKER = address(0xBB22);
    bytes32 internal constant PAIR = bytes32("BTC/USDC");

    // rates below are in the TENK scale, where 10 is 1 bp and 100000 is 100%
    uint32 internal constant TENK = 100000;
    uint32 internal constant CAP_1BP = 10;
    // getRates takes bps and multiplies by 10, so 2 in gives 20 out
    uint256 internal constant TAKER_RATE_BPS = 2;

    function setUp() public {
        helper = new PortfolioSubHelper();
        helper.initialize();
        helper.setTakerFeeCap(PAIR, MAKER, CAP_1BP);
    }

    /// @dev Mirrors PortfolioSub.calculateFeeAmounts for a SELL side maker, where the taker fee is
    /// charged on the base amount
    function _split(uint256 _notional) internal view returns (uint256 takerFee, uint256 collector, uint256 protocolFee) {
        (, uint256 taker, , uint32 collectorRate) = helper.getRates(MAKER, TAKER, PAIR, 0, TAKER_RATE_BPS);
        takerFee = UtilsLibrary.getFee(_notional, taker);
        if (collectorRate > 0 && takerFee > 0) {
            collector = (_notional * collectorRate) / TENK;
            if (collector > takerFee) {
                collector = takerFee;
            }
        }
        // PortfolioSub.safeIncrease gives feeAddress the remainder
        protocolFee = takerFee - collector;
    }

    /// @dev The rate the collector actually realised on this fill, back in the TENK scale
    function _effectiveRate(uint256 _collector, uint256 _notional) internal pure returns (uint256) {
        return (_collector * TENK) / _notional;
    }

    /// @dev A normal sized fill. The cap does exactly what it says: 1 bp to the collector out of the
    /// 2 bp taker fee, and feeAddress keeps the other 1 bp.
    function test_NormalFill_RespectsTheCap() public {
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(50_000);

        assertEq(takerFee, 10, "taker fee");
        assertEq(collector, 5, "collector");
        assertEq(protocolFee, 5, "protocol");
        assertEq(_effectiveRate(collector, 50_000), CAP_1BP, "collector realised exactly its cap");
    }

    /// @dev The taker fee here is exactly 1.0 before any flooring. The collector is owed half a unit,
    /// which cannot be paid, so it takes nothing and the whole unit falls to feeAddress.
    function test_DustFill_UnitFallsToFeeAddress() public {
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(5_000);

        assertEq(takerFee, 1, "taker fee floored to one unit");
        assertEq(collector, 0, "collector owed 0.5 units, cannot be paid a fraction");
        assertEq(protocolFee, 1, "feeAddress keeps the remainder");
    }

    /// @dev Smaller still. The taker fee is itself floored up here, and all of it stays with feeAddress.
    function test_SmallerFill_UnitStillFallsToFeeAddress() public {
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(1_000);

        assertEq(takerFee, 1, "taker fee floored to one unit");
        assertEq(collector, 0, "collector owed 0.1 units");
        assertEq(protocolFee, 1, "feeAddress keeps the remainder");
    }

    /// @dev The first fill size where the collector's share is a whole unit on its own
    function test_BoundaryFill_CollectorFirstEarnsAUnit() public {
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(10_000);

        assertEq(takerFee, 2, "taker fee");
        assertEq(collector, 1, "collector");
        assertEq(protocolFee, 1, "protocol");
        assertEq(_effectiveRate(collector, 10_000), CAP_1BP, "collector realised exactly its cap");
    }

    /// @dev Even a cap at or above the taker rate doesn't earn the dust floor: the unit getFee floored a
    /// sub unit fee to is a penalty on the taker, so it falls to feeAddress and splitting maker orders
    /// into many small fills can't route it to the collector
    function test_FullCap_DustUnitFallsToFeeAddress() public {
        helper.setTakerFeeCap(PAIR, MAKER, TENK);
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(1_000);

        assertEq(takerFee, 1, "taker fee floored to one unit");
        assertEq(collector, 0, "collector earns no part of the floor");
        assertEq(protocolFee, 1, "floor unit goes to feeAddress");
    }

    /// @dev Above the floor a full cap still gives the collector the whole taker fee
    function test_FullCap_NormalFill_CollectorKeepsTheWholeFee() public {
        helper.setTakerFeeCap(PAIR, MAKER, TENK);
        (uint256 takerFee, uint256 collector, uint256 protocolFee) = _split(50_000);

        assertEq(takerFee, 10, "taker fee");
        assertEq(collector, 10, "collector is owed the whole fee at a 100% cap");
        assertEq(protocolFee, 0, "nothing left for feeAddress");
    }

    /// @dev The invariant the cap promises, across every fill size.
    function testFuzz_CollectorNeverRealisesMoreThanItsCap(uint256 _notional) public {
        uint256 notional = bound(_notional, 1, type(uint256).max / TENK);
        (, uint256 collector, ) = _split(notional);

        assertLe(_effectiveRate(collector, notional), CAP_1BP, "collector realised more than its cap");
        // and the remainder subtraction in safeIncrease can never underflow
        (uint256 takerFee, , ) = _split(notional);
        assertLe(collector, takerFee, "collector cut exceeded the fee it comes out of");
    }
}
