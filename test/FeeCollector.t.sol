// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, Vm} from "forge-std/Test.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin-v5/proxy/transparent/TransparentUpgradeableProxy.sol";
import {IAccessControl} from "@openzeppelin-v5/access/IAccessControl.sol";

import {FeeCollector} from "contracts/FeeCollector.sol";
import {ITradePairs} from "contracts/interfaces/ITradePairs.sol";
import {MockPortfolioLedger} from "test/mock/MockPortfolioLedger.sol";

contract FeeCollectorTest is Test {
    FeeCollector public collector;
    MockPortfolioLedger public portfolio;

    address internal constant PROXY_OWNER = address(0xAD1);
    address internal constant TREASURY = address(0x77EA);
    address internal constant BUYBACK = address(0xB0BB);
    address internal constant FEEDER = address(0xFEED);
    address internal constant ANYONE = address(0xA11CE);

    uint256 internal constant WEEK = 7 days;
    uint256 internal constant BUDGET = 60_000e18;

    bytes32 internal constant USDC = bytes32("USDC");
    bytes32 internal constant USDT = bytes32("USDt");
    bytes32 internal constant BTC = bytes32("BTC");
    bytes32 internal constant AVAX = bytes32("AVAX");
    bytes32 internal constant ALOT = bytes32("ALOT");
    bytes32 internal constant TAIL = bytes32("TAIL");

    bytes32[] internal syms;
    uint8[] internal decs;
    address internal implementation;

    // TokenSettled(uint256,bytes32,uint256,uint256,uint256,uint256)
    bytes32 internal constant TOKEN_SETTLED = keccak256("TokenSettled(uint256,bytes32,uint256,uint256,uint256,uint256)");

    function setUp() public {
        vm.warp(365 days); // so genesis can be backdated without underflowing

        implementation = address(new FeeCollector());
        portfolio = new MockPortfolioLedger();
        syms = [USDC, USDT, BTC, AVAX, ALOT, TAIL];
        decs = [6, 6, 8, 18, 18, 18];
        for (uint256 i = 0; i < syms.length; ++i) {
            portfolio.addToken(syms[i], decs[i]);
        }

        collector = _deploy(BUDGET, block.timestamp);

        uint256[] memory px = new uint256[](6);
        px[0] = 1e18; // USDC  $1
        px[1] = 1e18; // USDt  $1
        px[2] = 95_000e18; // BTC   $95k
        px[3] = 20e18; // AVAX  $20
        px[4] = 0.15e18; // ALOT  $0.15
        px[5] = 3e18; // TAIL  $3
        collector.setPrices(syms, px);

        bytes32[] memory order = new bytes32[](4);
        (order[0], order[1], order[2], order[3]) = (USDC, USDT, BTC, AVAX);
        collector.setOpexOrder(order);

        // the collector must be able to move tokens that are in auction
        portfolio.setAuctionTransferAllowed(address(collector), true);
    }

    /// @dev Only one CREATE so vm.expectRevert attaches to the proxy deploy, which is what reverts
    function _deploy(uint256 _budget, uint256 _genesis) internal returns (FeeCollector) {
        bytes memory data = abi.encodeCall(
            FeeCollector.initialize,
            (address(portfolio), TREASURY, BUYBACK, _budget, _genesis, address(this))
        );
        return FeeCollector(payable(address(new TransparentUpgradeableProxy(implementation, PROXY_OWNER, data))));
    }

    /// @dev closeEpoch rejects prices older than MAX_PRICE_AGE. Tests warp a week ahead, so the same
    /// prices are re-published first, leaving each test asserting what it was written to assert.
    function _refreshPrices() internal {
        uint256[] memory px = new uint256[](6);
        px[0] = 1e18;
        px[1] = 1e18;
        px[2] = 95_000e18;
        px[3] = 20e18;
        px[4] = 0.15e18;
        px[5] = 3e18;
        collector.setPrices(syms, px);
    }

    function _fund(bytes32 _symbol, uint256 _amount) internal {
        portfolio.credit(address(collector), _symbol, _amount);
    }

    function _held(bytes32 _symbol) internal view returns (uint256) {
        return portfolio.balances(address(collector), _symbol);
    }

    // ----------------------------------------------------------------------------------------------
    // deployment and configuration
    // ----------------------------------------------------------------------------------------------

    function test_Initialize_State() public view {
        assertEq(address(collector.portfolio()), address(portfolio));
        assertEq(collector.treasury(), TREASURY);
        assertEq(collector.buybackVault(), BUYBACK);
        assertEq(collector.weeklyOpexBudget(), BUDGET);
        assertEq(collector.nextEpochToClose(), 0);
        assertEq(collector.VERSION(), bytes32("1.0.2"));
        assertTrue(collector.hasRole(collector.DEFAULT_ADMIN_ROLE(), address(this)));
    }

    function testFuzz_Initialize_GenesisMustBeWithinOneEpochAndNotFuture(uint256 _offset, bool _future) public {
        uint256 offset = bound(_offset, 0, 30 days);
        if (_future) {
            vm.assume(offset > 0);
            vm.expectRevert(bytes("FC-IVGN-01"));
            _deploy(BUDGET, block.timestamp + offset);
        } else if (offset >= WEEK) {
            vm.expectRevert(bytes("FC-IVGN-01"));
            _deploy(BUDGET, block.timestamp - offset);
        } else {
            FeeCollector c = _deploy(BUDGET, block.timestamp - offset);
            assertEq(c.genesis(), block.timestamp - offset);
            assertEq(c.currentEpoch(), 0, "nothing may be owed at deployment");
        }
    }

    function testFuzz_SetWeeklyOpexBudget_CannotExceedCeiling(uint256 _budget) public {
        uint256 ceiling = collector.MAX_WEEKLY_OPEX_BUDGET();
        if (_budget > ceiling) {
            vm.expectRevert(bytes("FC-BGMX-01"));
            collector.setWeeklyOpexBudget(_budget);
        } else {
            collector.setWeeklyOpexBudget(_budget);
            assertEq(collector.weeklyOpexBudget(), _budget);
        }
    }

    function testFuzz_OnlyAdminCanConfigure(address _caller) public {
        vm.assume(_caller != address(this) && _caller != PROXY_OWNER);
        vm.startPrank(_caller);
        vm.expectRevert();
        collector.setWeeklyOpexBudget(1);
        vm.expectRevert();
        collector.setTreasury(_caller);
        vm.expectRevert();
        collector.setBuybackVault(_caller);
        vm.expectRevert();
        collector.setPortfolio(_caller);
        vm.stopPrank();
    }

    function test_SetPrices_OnlyFeederAndUpdatesTimestamp() public {
        bytes32[] memory s = new bytes32[](1);
        uint256[] memory p = new uint256[](1);
        (s[0], p[0]) = (USDC, 2e18);

        vm.prank(ANYONE);
        vm.expectRevert();
        collector.setPrices(s, p);

        collector.grantRole(collector.PRICE_FEEDER_ROLE(), FEEDER);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(FEEDER);
        collector.setPrices(s, p);
        assertEq(collector.prices(USDC), 2e18);
        assertEq(collector.pricesUpdatedAt(), block.timestamp, "one timestamp for the whole set");
    }

    function test_SetPrices_RevertIf_LengthMismatch() public {
        bytes32[] memory s = new bytes32[](2);
        uint256[] memory p = new uint256[](1);
        vm.expectRevert(bytes("FC-ARLM-01"));
        collector.setPrices(s, p);
    }

    // ----------------------------------------------------------------------------------------------
    // epoch grid
    // ----------------------------------------------------------------------------------------------

    function test_CloseEpoch_RevertIf_EpochStillAccruing() public {
        _refreshPrices();
        vm.expectRevert(bytes("FC-EPNC-01"));
        collector.closeEpoch();
        vm.warp(block.timestamp + WEEK - 1);
        _refreshPrices();
        vm.expectRevert(bytes("FC-EPNC-01"));
        collector.closeEpoch();
    }

    /// @dev closeEpoch is permissionless, so the only thing standing between a passer by and a
    /// settlement against a week old valuation is this check
    function test_CloseEpoch_RevertIf_PricesAreStale() public {
        _fund(USDC, 1_000e6);
        vm.warp(block.timestamp + WEEK);

        vm.expectRevert(bytes("FC-STPR-01"));
        collector.closeEpoch();
    }

    /// @dev The boundary itself is allowed, a second past it is not
    function test_CloseEpoch_PriceAgeBoundary() public {
        _fund(USDC, 1_000e6);
        vm.warp(block.timestamp + WEEK);
        _refreshPrices();

        vm.warp(block.timestamp + collector.MAX_PRICE_AGE());
        collector.closeEpoch(); // exactly MAX_PRICE_AGE old, still good

        _fund(USDC, 1_000e6);
        vm.warp(block.timestamp + WEEK + collector.MAX_PRICE_AGE() + 1);
        vm.expectRevert(bytes("FC-STPR-01"));
        collector.closeEpoch();
    }

    /// @dev A dead price feed defers closes rather than losing them. Once prices return, the missed
    /// epochs settle together and the budget covers every one of them.
    function testFuzz_CloseEpoch_StalePricesDeferRatherThanLose(uint8 _weeks) public {
        uint256 weeksDown = bound(uint256(_weeks), 2, 8);
        collector.setWeeklyOpexBudget(1_000e18);
        _fund(USDC, 100_000e6);

        vm.warp(block.timestamp + WEEK * weeksDown);
        vm.expectRevert(bytes("FC-STPR-01"));
        collector.closeEpoch();

        // feed comes back
        _refreshPrices();
        (, uint256 opexFunded, ) = _closeAndReadSummary();

        assertApproxEqAbs(opexFunded, 1_000e18 * weeksDown, 1e12, "missed epochs were not all funded");
        assertEq(collector.nextEpochToClose(), collector.currentEpoch(), "epochs left unsettled");
    }

    function test_CloseEpoch_IsPermissionless() public {
        _fund(USDC, 100e6);
        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        vm.prank(ANYONE);
        collector.closeEpoch();
        assertEq(_held(USDC), 0);
    }

    /// @dev A late close must not shift the grid, and missed epochs settle in a single call
    function testFuzz_CloseEpoch_MissedEpochsSettleInOneCall(uint8 _weeks) public {
        uint256 n = bound(uint256(_weeks), 1, 60);
        _fund(USDC, 100e6);
        vm.warp(block.timestamp + n * WEEK);

        assertEq(collector.currentEpoch(), n);
        _refreshPrices();
        vm.recordLogs();
        collector.closeEpoch();

        assertEq(collector.nextEpochToClose(), n, "grid drifted");
        assertEq(_held(USDC), 0);
        // closing again immediately is rejected
        _refreshPrices();
        vm.expectRevert(bytes("FC-EPNC-01"));
        collector.closeEpoch();
    }

    function test_CloseEpoch_EmptyCollectorIsANoOp() public {
        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        collector.closeEpoch();
        assertEq(collector.nextEpochToClose(), 1);
    }

    // ----------------------------------------------------------------------------------------------
    // settlement invariants, the reason these are fuzzed
    // ----------------------------------------------------------------------------------------------

    /// @dev The master reconciliation control: whatever accrued, the collector holds nothing afterwards
    /// and every unit is accounted for at exactly one of the two destinations.
    function testFuzz_CloseEpoch_EmptiesAndConserves(uint96[6] calldata _amounts, uint96 _budget) public {
        collector.setWeeklyOpexBudget(bound(uint256(_budget), 0, collector.MAX_WEEKLY_OPEX_BUDGET()));

        uint256[6] memory held;
        for (uint256 i = 0; i < 6; ++i) {
            held[i] = bound(uint256(_amounts[i]), 0, 1e24);
            if (held[i] > 0) _fund(syms[i], held[i]);
        }

        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        collector.closeEpoch();

        for (uint256 i = 0; i < 6; ++i) {
            assertEq(_held(syms[i]), 0, "collector not empty");
            assertEq(
                portfolio.balances(TREASURY, syms[i]) + portfolio.balances(BUYBACK, syms[i]),
                held[i],
                "value created or destroyed"
            );
        }
    }

    /// @dev toTreasury + toBuyback must equal the quantity on every emitted row, so the accounting
    /// record can never disagree with the transfers.
    function testFuzz_CloseEpoch_EventLegsSumToQuantity(uint96[6] calldata _amounts, uint96 _budget) public {
        collector.setWeeklyOpexBudget(bound(uint256(_budget), 0, collector.MAX_WEEKLY_OPEX_BUDGET()));
        uint256 funded;
        for (uint256 i = 0; i < 6; ++i) {
            uint256 a = bound(uint256(_amounts[i]), 0, 1e24);
            if (a > 0) {
                _fund(syms[i], a);
                ++funded;
            }
        }

        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        vm.recordLogs();
        collector.closeEpoch();
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 rows;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics[0] != TOKEN_SETTLED) continue;
            ++rows;
            (uint256 quantity, , uint256 toTreasury, uint256 toBuyback) = abi.decode(
                logs[i].data,
                (uint256, uint256, uint256, uint256)
            );
            assertEq(toTreasury + toBuyback, quantity, "legs do not sum to quantity");
        }
        assertEq(rows, funded, "one row per funded token");
    }

    /// @dev Opex can never draw more than the budget, nor more than the basket is worth.
    function testFuzz_CloseEpoch_OpexNeverExceedsBudgetOrBasket(uint96[6] calldata _amounts, uint96 _budget) public {
        uint256 budget = bound(uint256(_budget), 0, collector.MAX_WEEKLY_OPEX_BUDGET());
        collector.setWeeklyOpexBudget(budget);
        for (uint256 i = 0; i < 6; ++i) {
            uint256 a = bound(uint256(_amounts[i]), 0, 1e24);
            if (a > 0) _fund(syms[i], a);
        }

        vm.warp(block.timestamp + WEEK);
        (uint256 basketValue, uint256 opexFunded, uint256 shortfall) = _closeAndReadSummary();

        assertLe(opexFunded, budget, "drew more than the budget");
        assertLe(opexFunded, basketValue, "drew more than the basket was worth");
        assertEq(opexFunded + shortfall, budget, "funded and shortfall must reconstruct the budget");
    }

    /// @dev A lean epoch: if the basket cannot cover the budget, opex takes everything and the
    /// buyback vault is dormant. This is the launch condition and must hold for any small basket.
    function testFuzz_CloseEpoch_LeanEpochLeavesBuybackDormant(uint96[2] calldata _amounts) public {
        collector.setWeeklyOpexBudget(collector.MAX_WEEKLY_OPEX_BUDGET()); // $1m
        // stables only, 6 decimals at $1, so the bound maps directly to dollars and the basket is
        // provably far below the budget whatever the fuzzer picks
        bytes32[2] memory stables = [USDC, USDT];
        for (uint256 i = 0; i < 2; ++i) {
            uint256 a = bound(uint256(_amounts[i]), 0, 1_000e6); // at most $1,000 each
            if (a > 0) _fund(stables[i], a);
        }

        vm.warp(block.timestamp + WEEK);
        (uint256 basketValue, uint256 opexFunded, uint256 shortfall) = _closeAndReadSummary();
        assertLt(basketValue, collector.MAX_WEEKLY_OPEX_BUDGET(), "test premise broken, basket not lean");
        assertEq(opexFunded, basketValue, "opex should have taken the whole basket");
        assertGt(shortfall, 0, "a lean epoch must report a shortfall");

        for (uint256 i = 0; i < 2; ++i) {
            assertEq(portfolio.balances(BUYBACK, stables[i]), 0, "buyback funded ahead of runway");
        }
    }

    /// @dev Everything above the budget must reach the buyback vault, which is the guarantee the
    /// compile time ceiling exists to provide.
    function testFuzz_CloseEpoch_SurplusAlwaysReachesBuyback(uint96 _usdc, uint96 _budget) public {
        uint256 budget = bound(uint256(_budget), 0, 100_000e18);
        uint256 amount = bound(uint256(_usdc), 1e6, 1e18); // 1 to 1e12 USDC, $1 each
        collector.setWeeklyOpexBudget(budget);
        _fund(USDC, amount);

        vm.warp(block.timestamp + WEEK);
        (uint256 basketValue, uint256 opexFunded, ) = _closeAndReadSummary();

        if (basketValue > budget) {
            assertGt(portfolio.balances(BUYBACK, USDC), 0, "surplus did not reach the buyback vault");
            // opexFunded reports what was actually claimed. A partial draw floors to whole atomic
            // units, so it can fall a shade under the budget, bounded by one unit of USDC at $1
            assertApproxEqAbs(opexFunded, budget, 1e12, "budget was not drawn to within one atomic unit");
            assertLe(opexFunded, budget, "drew more than the budget");
        }
    }

    /// @dev A close that covers several missed epochs must fund the budget for each of them. Sweeping
    /// weeks of fees while funding one week would quietly route the difference to the buyback vault.
    function testFuzz_CloseEpoch_BudgetScalesWithEpochsCovered(uint8 _weeks) public {
        uint256 weeksMissed = bound(uint256(_weeks), 1, 12);
        uint256 budget = 1_000e18;
        collector.setWeeklyOpexBudget(budget);
        _fund(USDC, 100_000e6); // $100k, comfortably covers twelve weeks

        vm.warp(block.timestamp + WEEK * weeksMissed);
        (, uint256 opexFunded, ) = _closeAndReadSummary();

        assertApproxEqAbs(
            opexFunded,
            budget * weeksMissed,
            1e12,
            "budget did not scale with the number of epochs settled"
        );
    }

    /// @dev opexFunded is what the treasury actually received, not what was asked for. The two used to
    /// diverge because a partial draw wrote down the full ask while flooring the quantity.
    function testFuzz_CloseEpoch_FundedMatchesWhatTreasuryReceived(uint96 _budget) public {
        uint256 budget = bound(uint256(_budget), 1, 900e18);
        collector.setWeeklyOpexBudget(budget);
        _fund(USDC, 1_000e6); // $1,000, always more than the budget so the draw goes partial

        vm.warp(block.timestamp + WEEK);
        (, uint256 opexFunded, uint256 shortfall) = _closeAndReadSummary();

        // USDC is 6 decimals at $1, so the treasury balance converts straight back to USD
        uint256 received = portfolio.balances(TREASURY, USDC) * 1e12;
        assertEq(opexFunded, received, "opexFunded did not match what the treasury received");
        assertEq(opexFunded + shortfall, budget, "funded and shortfall must reconstruct the budget");
    }

    /// @dev A token whose atomic unit is worth more than the remaining budget cannot contribute. It
    /// must be stepped over so a finer grained token can cover the rest, not end the draw.
    function test_CloseEpoch_CoarseTokenDoesNotStallTheDraw() public {
        // BTC first, one sat is $0.00095 at $95k, so a budget under that cannot be met from BTC
        bytes32[] memory order = new bytes32[](2);
        (order[0], order[1]) = (BTC, USDC);
        collector.setOpexOrder(order);
        collector.setWeeklyOpexBudget(5e14); // $0.0005, under one sat

        _fund(BTC, 1e8); // 1 BTC
        _fund(USDC, 1_000e6);

        vm.warp(block.timestamp + WEEK);
        (, uint256 opexFunded, ) = _closeAndReadSummary();

        assertEq(portfolio.balances(TREASURY, BTC), 0, "BTC could not express the budget yet was drawn");
        assertEq(portfolio.balances(TREASURY, USDC), 500, "USDC did not cover the budget BTC skipped");
        assertEq(opexFunded, 5e14, "budget was abandoned instead of passed to a finer token");
    }

    /// @dev The configured order is a priority, not a hint: a listed symbol must be exhausted before
    /// an unlisted one is touched at all.
    function testFuzz_CloseEpoch_DrawsInConfiguredOrder(uint96 _budget) public {
        // USDC is first in opexOrder, TAIL is not in it at all
        _fund(USDC, 1_000e6); // $1,000
        _fund(TAIL, 1_000e18); // $3,000
        uint256 budget = bound(uint256(_budget), 1e18, 1_000e18); // never more than USDC alone covers
        collector.setWeeklyOpexBudget(budget);

        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        collector.closeEpoch();

        assertEq(portfolio.balances(TREASURY, TAIL), 0, "unlisted symbol drawn before the listed one");
        assertEq(portfolio.balances(BUYBACK, TAIL), 1_000e18, "tail should be untouched");
        assertGt(portfolio.balances(TREASURY, USDC), 0, "listed symbol not drawn first");
    }

    /// @dev An unpriced token is valued at zero and must flow entirely to the buyback vault, never
    /// fund operations. That keeps a newly listed pair from being mis-valued.
    function testFuzz_CloseEpoch_UnpricedTokenGoesEntirelyToBuyback(uint96 _amount) public {
        bytes32 fresh = bytes32("NEW");
        portfolio.addToken(fresh, 18);
        uint256 amount = bound(uint256(_amount), 1, 1e24);
        _fund(fresh, amount);
        collector.setWeeklyOpexBudget(collector.MAX_WEEKLY_OPEX_BUDGET());

        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        collector.closeEpoch();

        assertEq(portfolio.balances(TREASURY, fresh), 0, "unpriced token funded opex");
        assertEq(portfolio.balances(BUYBACK, fresh), amount);
    }

    /// @dev A token in auction must still be swept, otherwise one auction blocks the weekly close.
    function test_CloseEpoch_SweepsAuctionToken() public {
        _fund(USDC, 500e6);
        portfolio.setAuctionMode(USDC, ITradePairs.AuctionMode.OPEN);
        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        collector.closeEpoch();
        assertEq(_held(USDC), 0, "auction token was not swept");
    }

    function test_CloseEpoch_RevertsWithoutAuctionTransferRole() public {
        portfolio.setAuctionTransferAllowed(address(collector), false);
        _fund(USDC, 500e6);
        portfolio.setAuctionMode(USDC, ITradePairs.AuctionMode.OPEN);
        vm.warp(block.timestamp + WEEK);
        _refreshPrices();
        vm.expectRevert(MockPortfolioLedger.AuctionRestricted.selector);
        collector.closeEpoch();
    }

    /// @dev Repeated closes over many epochs must never leak a unit or strand a balance.
    function testFuzz_CloseEpoch_RepeatedEpochsStayBalanced(uint96[5] calldata _amounts) public {
        uint256 total;
        for (uint256 e = 0; e < 5; ++e) {
            uint256 a = bound(uint256(_amounts[e]), 0, 1e24);
            if (a > 0) {
                _fund(AVAX, a);
                total += a;
            }
            vm.warp(block.timestamp + WEEK);
            _refreshPrices();
        collector.closeEpoch();
            assertEq(_held(AVAX), 0, "balance stranded between epochs");
        }
        assertEq(
            portfolio.balances(TREASURY, AVAX) + portfolio.balances(BUYBACK, AVAX),
            total,
            "cumulative conservation broken"
        );
    }

    function _closeAndReadSummary() internal returns (uint256 basketValue, uint256 opexFunded, uint256 shortfall) {
        _refreshPrices();
        vm.recordLogs();
        collector.closeEpoch();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("EpochClosed(uint256,uint256,uint256,uint256,uint256)");
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics[0] == sig) {
                return abi.decode(logs[i].data, (uint256, uint256, uint256));
            }
        }
        revert("EpochClosed not emitted");
    }
}
