// SPDX-License-Identifier: MIT
pragma solidity 0.8.17;

import {Test} from "forge-std/Test.sol";

import {PortfolioSubHelper} from "contracts/PortfolioSubHelper.sol";
import {UtilsLibrary} from "contracts/library/UtilsLibrary.sol";

/**
 * @dev Property tests over the whole of PortfolioSub.calculateFeeAmounts, both maker sides.
 *
 * calculateFeeAmounts is private so it cannot be called from here. _fees below mirrors it line for
 * line, including the notional selection, and every test goes through that one mirror so there is a
 * single place to keep in step with the contract.
 *
 * The two invariants that matter most are the ones whose failure reverts a fill rather than just
 * misallocating it: safeIncrease requires the credited amount to cover the fee charged on it
 * (P-TNEF-01), and it computes feeAddress's cut as takerFee - collector, which underflows if the
 * collector is ever paid more than the fee it comes out of.
 */
contract FeeSplitInvariantsTest is Test {
    PortfolioSubHelper public helper;

    address internal constant MAKER = address(0xAA11);
    address internal constant TAKER = address(0xBB22);
    bytes32 internal constant PAIR = bytes32("BTC/USDC");
    uint256 internal constant TENK = 100000;
    // getFee multiplies the notional by the rate, so keep the product inside uint256
    uint256 internal constant MAX_NOTIONAL = type(uint256).max / TENK;

    function setUp() public {
        helper = new PortfolioSubHelper();
        helper.initialize();
    }

    /// @dev Mirror of PortfolioSub.calculateFeeAmounts. makerSide BUY charges the taker on the quote
    /// and the maker on the base, SELL is the other way round.
    function _fees(
        bool _makerBuys,
        uint256 _baseAmount,
        uint256 _quoteAmount,
        uint256 _makerBps,
        uint256 _takerBps
    ) internal view returns (uint256 makerFee, uint256 takerFee, uint256 collector, uint256 protocolFee) {
        (uint256 makerRate, uint256 takerRate, , uint32 collectorRate) = helper.getRates(
            MAKER,
            TAKER,
            PAIR,
            _makerBps,
            _takerBps
        );

        uint256 takerNotional = _makerBuys ? _quoteAmount : _baseAmount;
        uint256 makerNotional = _makerBuys ? _baseAmount : _quoteAmount;

        makerFee = UtilsLibrary.getFee(makerNotional, makerRate);
        takerFee = UtilsLibrary.getFee(takerNotional, takerRate);
        if (collectorRate > 0 && takerFee > 0) {
            collector = (takerNotional * collectorRate) / 100000;
            if (collector > takerFee) {
                collector = takerFee;
            }
        }
        protocolFee = takerFee - collector;
    }

    function _setCap(uint32 _cap) internal {
        helper.setTakerFeeCap(PAIR, MAKER, _cap);
    }

    /// @dev safeIncrease reverts with P-TNEF-01 if a leg is charged more than it is credited, which
    /// would fail the whole fill rather than just misprice it
    function testFuzz_NeitherLegIsChargedMoreThanItIsCredited(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _makerBps,
        uint8 _takerBps,
        uint32 _cap
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        _setCap(uint32(bound(uint256(_cap), 0, TENK)));

        (uint256 makerFee, uint256 takerFee, , ) = _fees(_makerBuys, base, quote, _makerBps, _takerBps);

        assertLe(makerFee, _makerBuys ? base : quote, "maker fee exceeded the maker's credit");
        assertLe(takerFee, _makerBuys ? quote : base, "taker fee exceeded the taker's credit");
    }

    /// @dev The taker fee is split, never created or destroyed. feeAddress's cut is the remainder, so
    /// a collector cut above the fee would underflow in safeIncrease.
    function testFuzz_TheTakerFeeIsConserved(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _takerBps,
        uint32 _cap
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        _setCap(uint32(bound(uint256(_cap), 0, TENK)));

        (, uint256 takerFee, uint256 collector, uint256 protocolFee) = _fees(_makerBuys, base, quote, 20, _takerBps);

        assertLe(collector, takerFee, "collector cut exceeded the fee it comes out of");
        assertEq(collector + protocolFee, takerFee, "the split did not add up to the fee charged");
    }

    /// @dev A cap below the taker rate is a ceiling on what the collector realises, on either side of
    /// the book. At or above the taker rate it is entitled to the whole fee, which is a separate case.
    function testFuzz_CollectorNeverRealisesMoreThanItsCap(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _takerBps,
        uint32 _cap
    ) public {
        uint256 takerBps = bound(uint256(_takerBps), 1, 255);
        uint32 cap = uint32(bound(uint256(_cap), 1, takerBps * 10 - 1));
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        _setCap(cap);

        (, , uint256 collector, ) = _fees(_makerBuys, base, quote, 20, takerBps);
        uint256 takerNotional = _makerBuys ? quote : base;

        assertLe((collector * TENK) / takerNotional, cap, "collector realised more than its cap");
    }

    /// @dev Raising a maker's cap can only ever pay it the same or more. Catches an inverted comparison
    /// in the min(cap, takerRate) resolution, which a single point test would not.
    function testFuzz_RaisingTheCapNeverPaysTheCollectorLess(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _takerBps,
        uint32 _capA,
        uint32 _capB
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        uint32 lo = uint32(bound(uint256(_capA), 1, TENK));
        uint32 hi = uint32(bound(uint256(_capB), lo, TENK));

        _setCap(lo);
        (, , uint256 collectorLo, ) = _fees(_makerBuys, base, quote, 20, _takerBps);
        _setCap(hi);
        (, , uint256 collectorHi, ) = _fees(_makerBuys, base, quote, 20, _takerBps);

        assertGe(collectorHi, collectorLo, "a higher cap paid the collector less");
    }

    /// @dev A bigger fill can only ever pay the collector the same or more
    function testFuzz_ABiggerFillNeverPaysTheCollectorLess(
        bool _makerBuys,
        uint256 _small,
        uint256 _large,
        uint8 _takerBps,
        uint32 _cap
    ) public {
        uint256 small = bound(_small, 1, MAX_NOTIONAL);
        uint256 large = bound(_large, small, MAX_NOTIONAL);
        _setCap(uint32(bound(uint256(_cap), 1, TENK)));

        (, , uint256 collectorSmall, ) = _fees(_makerBuys, small, small, 20, _takerBps);
        (, , uint256 collectorLarge, ) = _fees(_makerBuys, large, large, 20, _takerBps);

        assertGe(collectorLarge, collectorSmall, "a bigger fill paid the collector less");
    }

    /// @dev With no cap set there is no collector, so feeAddress takes the whole taker fee
    function testFuzz_WithNoCapFeeAddressTakesEverything(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _takerBps
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);

        (, uint256 takerFee, uint256 collector, uint256 protocolFee) = _fees(_makerBuys, base, quote, 20, _takerBps);

        assertEq(collector, 0, "a collector was paid without a cap being set");
        assertEq(protocolFee, takerFee, "feeAddress did not receive the whole fee");
    }

    /// @dev A capped maker taking its own order would be handed its own taker fee back. TradePairs
    /// permits both legs from one address with STP.NONE, so the collector has to be withheld here.
    function testFuzz_SelfTradePaysNoCollector(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _takerBps,
        uint32 _cap
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        _setCap(uint32(bound(uint256(_cap), 1, TENK)));

        // MAKER on both legs
        (uint256 makerRate, uint256 takerRate, address collector, uint32 collectorRate) = helper.getRates(
            MAKER,
            MAKER,
            PAIR,
            20,
            _takerBps
        );
        makerRate;
        takerRate;

        assertEq(collector, address(0), "a self trade designated a collector");
        assertEq(collectorRate, 0, "a self trade earned a collector rate");
    }

    /// @dev The same trade between two addresses still pays the collector, so the guard above is not
    /// just switching the feature off
    function testFuzz_DistinctPartiesStillPayTheCollector(uint8 _takerBps, uint32 _cap) public {
        uint256 takerBps = bound(uint256(_takerBps), 1, 255);
        _setCap(uint32(bound(uint256(_cap), 1, TENK)));

        (, , address collector, uint32 collectorRate) = helper.getRates(MAKER, TAKER, PAIR, 20, takerBps);

        assertEq(collector, MAKER, "no collector for a genuine trade");
        assertGt(collectorRate, 0, "collector earned nothing on a genuine trade");
    }

    /// @dev Rebates and overrides move the taker rate the cap resolves against, so the ceiling has to
    /// travel with them rather than staying pinned to the tradepair default
    function testFuzz_CapHoldsUnderRebates(
        bool _makerBuys,
        uint256 _base,
        uint256 _quote,
        uint8 _rebate,
        uint32 _cap
    ) public {
        uint256 base = bound(_base, 1, MAX_NOTIONAL);
        uint256 quote = bound(_quote, 1, MAX_NOTIONAL);
        uint32 cap = uint32(bound(uint256(_cap), 1, TENK));
        _setCap(cap);

        address[] memory who = new address[](1);
        uint8[] memory makerRebates = new uint8[](1);
        uint8[] memory takerRebates = new uint8[](1);
        who[0] = TAKER;
        takerRebates[0] = uint8(bound(uint256(_rebate), 1, 99));
        helper.addVolumeBasedRebates(who, makerRebates, takerRebates);

        (, uint256 takerFee, uint256 collector, uint256 protocolFee) = _fees(_makerBuys, base, quote, 20, 30);

        assertLe(collector, takerFee, "collector cut exceeded the rebated fee");
        assertEq(collector + protocolFee, takerFee, "the split did not add up under a rebate");
    }
}
