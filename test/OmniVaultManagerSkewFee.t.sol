// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "./OmniVaultManager.t.sol";

/// @dev Deposit skew fee. Vault 0 holds token 0 (base) and token 1 (quote) with 10,000e18 shares. Amounts are whole
///      units (precision 0), so with a price of 1e18 an amount is its USD value. _setupRewardVault adds vault 1, which
///      also holds token 2, a reward token outside the band.
contract OmniVaultManagerSkewFeeTest is OmniVaultManagerTest {
    uint16 constant BASE = 0;
    uint16 constant QUOTE = 1;
    uint16 constant REWARD = 2;
    uint256 constant SHARES = 10_000e18;
    bytes32 constant DEPOSIT_FEE_SIG = keccak256("DepositFee(bytes32,uint16,uint256)");

    // finalization state used by _settle
    uint256 basePrice = 1e18;
    uint256 baseBal = 60_000;
    uint256 quoteBal = 40_000;
    uint256 rewardBal;
    // vault the helpers act on
    uint16 vault;

    IOmniVaultManager.DepositFufillment[] deposits;
    IOmniVaultManager.WithdrawalFufillment[] withdrawals;
    bytes32 constant REQUEST_UPDATE_SIG = keccak256("TransferRequestUpdate(bytes32,uint256,address,uint8,uint16[],uint256[])");
    bytes32 constant DISPATCH_SIG = keccak256("DispatchAssets(address,bytes32[],uint256[])");
    // per request, from the last _settle: shares minted, whether it was reported as a success, and as refunded
    mapping(bytes32 => uint256) mintedOf;
    mapping(bytes32 => bool) succeeded;
    mapping(bytes32 => bool) refunded;
    // token amounts sent out by the executor in the last _settle (refunds and withdrawals), in order
    uint256[][] dispatched;
    // _settle pauses the contract between the finalize and the settle
    bool pauseAfterFinalize;
    // revert _settle expects from the settle, none if empty
    bytes settleRevert;

    // DepositFee events emitted by the last _settle
    struct Fee {
        bytes32 requestId;
        uint16 tokenId;
        uint256 amount;
        uint256 feeUsd;
    }
    Fee[] fees;

    function _setFee(uint16 _feeBps, uint16 _minBaseBps, uint16 _maxBaseBps) internal {
        vm.prank(ADMIN);
        manager.setSkewFeeConfig(
            vault,
            IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, _feeBps, _minBaseBps, _maxBaseBps)
        );
    }

    /// @dev Registers vault 1 holding base, quote and a reward token, with 10,000e18 shares, and points the helpers at it
    function _setupRewardVault() internal {
        vm.startPrank(ADMIN);
        _setupToken(bytes32("AVAX"), REWARD);
        MockOmniVaultShare rewardVaultShare = new MockOmniVaultShare();
        rewardVaultShare.setVaultId(1);

        IOmniVaultManager.VaultDetails memory details = manager.getVaultDetails(0);
        details.shareToken = address(rewardVaultShare);
        details.tokens = new uint16[](3);
        (details.tokens[0], details.tokens[1], details.tokens[2]) = (BASE, QUOTE, REWARD);
        uint256[] memory amounts = new uint256[](3);
        (amounts[0], amounts[1], amounts[2]) = (1_000, 1_000, 1_000);
        manager.registerVault(1, details, details.tokens, amounts, uint208(SHARES));
        vm.stopPrank();
        vault = 1;
    }

    function _deposit(uint256 _baseAmount, uint256 _quoteAmount) internal returns (bytes32) {
        return _deposit(_baseAmount, _quoteAmount, 0);
    }

    function _deposit(
        uint256 _baseAmount,
        uint256 _quoteAmount,
        uint256 _rewardAmount
    ) internal returns (bytes32 requestId) {
        return _depositAs(proposer, [_baseAmount, _quoteAmount, _rewardAmount], true);
    }

    /// @dev _process false makes _settle refund the request
    function _depositAs(address _user, uint256[3] memory all, bool _process) internal returns (bytes32 requestId) {
        uint256 len;
        for (uint16 t = 0; t < 3; t++) {
            if (all[t] > 0) len++;
        }
        uint16[] memory tokenIds = new uint16[](len);
        uint256[] memory amounts = new uint256[](len);
        uint256 i;
        for (uint16 t = 0; t < 3; t++) {
            if (all[t] > 0) (tokenIds[i], amounts[i++]) = (t, all[t]);
        }
        vm.prank(_user);
        requestId = manager.requestDeposit(vault, tokenIds, amounts);
        deposits.push(IOmniVaultManager.DepositFufillment(requestId, _process, tokenIds, amounts));
    }

    /// @dev Finalizes and settles every deposit made with _deposit, returns the shares minted to the proposer.
    ///      Quote and reward tokens are priced at $1.
    function _settle() internal returns (uint256 minted) {
        IOmniVaultManager.VaultDetails memory details = manager.getVaultDetails(vault);
        uint256[] memory prices = new uint256[](manager.tokenIndex());
        uint256[] memory balances = new uint256[](details.tokens.length);
        uint256[3] memory allBalances = [baseBal, quoteBal, rewardBal];
        for (uint256 t = 0; t < prices.length; t++) {
            prices[t] = t == BASE ? basePrice : 1e18;
        }
        for (uint256 t = 0; t < balances.length; t++) {
            balances[t] = allBalances[details.tokens[t]];
        }
        IOmniVaultManager.VaultState[] memory vaults = new IOmniVaultManager.VaultState[](1);
        vaults[0] = IOmniVaultManager.VaultState(vault, details.tokens, balances);

        uint256 sharesBefore = IERC20(details.shareToken).balanceOf(proposer);
        vm.prank(SETTLER);
        manager.finalizeBatch(prices, vaults);
        if (pauseAfterFinalize) {
            vm.prank(ADMIN);
            manager.pause();
        }
        vm.recordLogs();
        if (settleRevert.length > 0) vm.expectRevert(settleRevert);
        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
        minted = IERC20(details.shareToken).balanceOf(proposer) - sharesBefore;

        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == DEPOSIT_FEE_SIG) {
                (uint16 tokenId, uint256 feeUsd) = abi.decode(logs[i].data, (uint16, uint256));
                // the fee in token units, as a listener works it out from feeUsd and the batch price
                uint256 price = tokenId == BASE ? basePrice : 1e18;
                fees.push(Fee(logs[i].topics[1], tokenId, (feeUsd * 1e18) / price, feeUsd));
            } else if (logs[i].topics[0] == REQUEST_UPDATE_SIG) {
                (IOmniVaultManager.RequestStatus status, , uint256[] memory amounts) = abi.decode(
                    logs[i].data,
                    (IOmniVaultManager.RequestStatus, uint16[], uint256[])
                );
                if (status == IOmniVaultManager.RequestStatus.DEPOSIT_SUCCESS) {
                    mintedOf[logs[i].topics[1]] = amounts[0];
                    succeeded[logs[i].topics[1]] = true;
                } else if (status == IOmniVaultManager.RequestStatus.DEPOSIT_FAILED) {
                    refunded[logs[i].topics[1]] = true;
                }
            } else if (logs[i].topics[0] == DISPATCH_SIG) {
                (, , uint256[] memory amounts) = abi.decode(logs[i].data, (address, bytes32[], uint256[]));
                dispatched.push(amounts);
            }
        }
    }

    function _assertFee(uint256 _index, bytes32 _requestId, uint16 _tokenId, uint256 _amount) internal view {
        assertEq(fees[_index].requestId, _requestId, "fee request");
        assertEq(fees[_index].tokenId, _tokenId, "fee token");
        assertEq(fees[_index].amount, _amount, "fee amount");
    }

    // vault value is $100,000 for 10,000e18 shares, so $10 mints 1e18 shares. A fee stays in the vault, so every
    // deposit of the batch is priced against the vault value plus the batch's fees
    function test_SkewFee_Off_MintsFullShares() public {
        _deposit(10_000, 0);
        assertEq(_settle(), 1_000e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_QuoteDepositIsFree() public {
        _setFee(100, 0, 5_000);
        _deposit(0, 10_000);
        assertEq(_settle(), 1_000e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_BasePastBand_PaysOnTheAddedExcess() public {
        _setFee(100, 0, 5_000);
        // base is $60,000 of $100,000: $10,000 over the 50% line. $10,000 more base makes it $70,000 of $110,000,
        // $15,000 over. 1% of the added $5,000 is $50
        bytes32 requestId = _deposit(10_000, 0);
        assertEq(_settle(), (9_950 * SHARES) / 100_050);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 50);
    }

    function test_SkewFee_ReportedInBaseTokenUnits() public {
        _setFee(100, 0, 5_000);
        // same USD values as above with base at $2: the $50 fee is 25 base tokens
        (basePrice, baseBal) = (2e18, 30_000);
        bytes32 requestId = _deposit(5_000, 0);
        assertEq(_settle(), (9_950 * SHARES) / 100_050);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 25);
        assertEq(fees[0].feeUsd, 50);
    }

    function test_SkewFee_OnlyThePartCrossingTheBandPays() public {
        _setFee(100, 0, 5_000);
        // $40,000 of $100,000, inside the band. $30,000 more base makes it $70,000 of $130,000, $5,000 over
        (baseBal, quoteBal) = (40_000, 60_000);
        bytes32 requestId = _deposit(30_000, 0);
        assertEq(_settle(), (29_950 * SHARES) / 100_050);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 50);
    }

    function test_SkewFee_BalancedDepositIntoSkewedVaultIsFree() public {
        _setFee(100, 0, 5_000);
        // $5,000 each side keeps the excess at $10,000 ($65,000 of $110,000)
        _deposit(5_000, 5_000);
        assertEq(_settle(), 1_000e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_TwoBaseDepositsInABatch_EachPaysItsOwnPush() public {
        _setFee(100, 0, 5_000);
        bytes32 first = _deposit(10_000, 0);
        bytes32 second = _deposit(10_000, 0);
        // first: $10,000 over -> $15,000 over. second: $80,000 of $120,000, $20,000 over. $50 each
        assertEq(_settle(), 2 * ((9_950 * SHARES) / 100_100));
        assertEq(fees.length, 2);
        _assertFee(0, first, BASE, 50);
        _assertFee(1, second, BASE, 50);
    }

    function test_SkewFee_EarlierQuoteDepositInTheBatchMakesRoom() public {
        _setFee(100, 0, 5_000);
        // quote first: $60,000 of $140,000 is back inside the band, then $70,000 of $150,000 still is
        _deposit(0, 40_000);
        _deposit(10_000, 0);
        assertEq(_settle(), 5_000e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_TwoSidedBand_QuoteDepositBelowMinPaysInQuote() public {
        _setFee(100, 4_500, 5_500);
        // $50,000 of $100,000. $30,000 of quote makes it $50,000 of $130,000: the 45% line is $58,500, $8,500 short
        (baseBal, quoteBal) = (50_000, 50_000);
        bytes32 requestId = _deposit(0, 30_000);
        assertEq(_settle(), (29_915 * SHARES) / 100_085);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, QUOTE, 85);
    }

    function test_SkewFee_TwoSidedBand_DepositInsideBandIsFree() public {
        _setFee(100, 4_500, 5_500);
        (baseBal, quoteBal) = (50_000, 50_000);
        // $55,000 of $105,000 is 52.4%
        _deposit(5_000, 0);
        assertEq(_settle(), 500e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_EmptyVault_FirstDepositIsFree() public {
        _setFee(100, 0, 5_000);
        vm.mockCall(address(shareToken), abi.encodeWithSignature("totalSupply()"), abi.encode(0));

        _deposit(10_000, 0);
        // no shares yet: minted 1:1 with the deposit's USD value
        assertEq(_settle(), 10_000);
        assertEq(fees.length, 0);
    }

    /// @dev Value of _shares once the batch has settled: the vault then holds its $100,000 plus every deposit
    function _valueOf(uint256 _shares, uint256 _deposited) internal view returns (uint256) {
        return (_shares * (100_000 + _deposited)) / shareToken.totalSupply();
    }

    function test_SkewFee_DepositorDoesNotOwnPartOfItsOwnFee() public {
        _setFee(100, 0, 5_000);
        // $50,000 of base into the $60,000 / $40,000 vault: $10,000 over the line becomes $35,000 over, fee $250.
        // The depositor's shares must be worth the deposit less the whole fee, the holders gain all $250
        _deposit(50_000, 0);
        uint256 minted = _settle();
        assertApproxEqAbs(_valueOf(minted, 50_000), 50_000 - 250, 1, "depositor value");
        assertApproxEqAbs(_valueOf(SHARES, 50_000), 100_000 + 250, 1, "holders value");
    }

    function test_SkewFee_LaterDepositInTheBatchGetsNoneOfAnEarlierFee() public {
        _setFee(100, 0, 5_000);
        _deposit(50_000, 0); // pays $250
        _deposit(25_000, 25_000); // half base: keeps the excess where it is, pays nothing
        uint256 minted = _settle();
        // both requests are the proposer's: together they are worth both deposits less the one fee
        assertEq(fees.length, 1);
        assertApproxEqAbs(_valueOf(minted, 100_000), 100_000 - 250, 1, "depositors value");
        assertApproxEqAbs(_valueOf(SHARES, 100_000), 100_000 + 250, 1, "holders value");
    }

    function test_SkewFee_RefundedDepositInTheBatch_DoesNotShiftTheOthers() public {
        _setFee(100, 0, 5_000);
        // the refund sits between two processed deposits and would have paid a fee itself
        bytes32 first = _deposit(10_000, 0);
        bytes32 refund = _depositAs(proposer, [uint256(40_000), 0, 0], false);
        bytes32 last = _deposit(10_000, 0);
        _settle();
        // as if the refunded request was never there: $50 each, priced against $100,000 + $100
        assertEq(mintedOf[first], (9_950 * SHARES) / 100_100);
        assertEq(mintedOf[last], (9_950 * SHARES) / 100_100);
        assertTrue(refunded[refund]);
        assertFalse(succeeded[refund], "refund also reported as a success");
        assertTrue(succeeded[first] && succeeded[last]);
        assertFalse(refunded[first] || refunded[last]);
        assertEq(fees.length, 2);
        assertEq(dispatched.length, 1);
        assertEq(dispatched[0][0], 40_000);
    }

    function test_SkewFee_WithdrawalInTheBatch_IsPaidFromTheBalancesBeforeIt() public {
        _setFee(100, 0, 5_000);
        vm.startPrank(proposer);
        shareToken.approve(address(manager), 1_000e18);
        bytes32 withdrawalId = manager.requestWithdrawal(0, 1_000e18);
        vm.stopPrank();
        withdrawals.push(IOmniVaultManager.WithdrawalFufillment(withdrawalId, true));
        bytes32 depositId = _deposit(10_000, 0);
        _settle();
        // a tenth of the shares takes a tenth of each balance, whatever the deposit and its fee add
        assertEq(dispatched.length, 1);
        assertEq(dispatched[0][0], 6_000);
        assertEq(dispatched[0][1], 4_000);
        // the deposit is priced against what the holders that stay own: 9/10 of the shares and of the value
        assertEq(mintedOf[depositId], (9_950 * (SHARES - 1_000e18)) / 90_050);
    }

    function test_SkewFee_WithdrawalInTheBatch_FeeGoesOnlyToTheHoldersThatStay() public {
        _setFee(100, 0, 5_000);
        // half the shares leave: $30,000 / $20,000 remain. $50,000 of base takes $5,000 over the line to $30,000
        // over, fee $250. The depositor must not win any of it back through the shares that left
        vm.startPrank(proposer);
        shareToken.approve(address(manager), SHARES / 2);
        bytes32 withdrawalId = manager.requestWithdrawal(0, uint208(SHARES / 2));
        vm.stopPrank();
        withdrawals.push(IOmniVaultManager.WithdrawalFufillment(withdrawalId, true));
        _deposit(50_000, 0);
        uint256 minted = _settle();
        uint256 supply = shareToken.totalSupply();
        assertApproxEqAbs((minted * 100_000) / supply, 50_000 - 250, 1, "depositor value");
        assertApproxEqAbs(((supply - minted) * 100_000) / supply, 50_000 + 250, 1, "holders value");
    }

    function test_SkewFee_TokenLeftOutOfTheState_HasNoBalanceInTheNextBatch() public {
        _setFee(100, 0, 5_000);
        _deposit(10_000, 0);
        _settle();
        delete deposits;
        // same transaction: the next batch's state leaves out the base token, the vault holds none of it.
        // $10,000 of base into $20,000 of quote stays under 50% and is free; $60,000 of base read from the
        // previous batch would charge it $50
        bytes32 depositId = _deposit(10_000, 0);
        uint256[] memory prices = new uint256[](manager.tokenIndex());
        for (uint256 t = 0; t < prices.length; t++) {
            prices[t] = 1e18;
        }
        uint16[] memory tokenIds = new uint16[](1);
        tokenIds[0] = QUOTE;
        uint256[] memory balances = new uint256[](1);
        balances[0] = 20_000;
        IOmniVaultManager.VaultState[] memory vaults = new IOmniVaultManager.VaultState[](1);
        vaults[0] = IOmniVaultManager.VaultState(vault, tokenIds, balances);
        vm.startPrank(SETTLER);
        manager.finalizeBatch(prices, vaults);
        vm.recordLogs();
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            assertTrue(logs[i].topics[0] != DEPOSIT_FEE_SIG || logs[i].topics[1] != depositId, "fee charged");
        }
    }

    function test_SkewFee_EmptyVault_EveryDepositOfTheBatchIsFree() public {
        _setFee(100, 0, 5_000);
        vm.mockCall(address(shareToken), abi.encodeWithSignature("totalSupply()"), abi.encode(0));
        _deposit(10_000, 0);
        _deposit(5_000, 0);
        assertEq(_settle(), 15_000);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_TwoVaultsInABatch_EachIsPricedOnItsOwnFees() public {
        _setFee(100, 0, 5_000);
        bytes32 inVault0 = _deposit(10_000, 0); // $50
        _setupRewardVault();
        _setFee(100, 0, 5_000);
        bytes32 inVault1 = _deposit(20_000, 0); // $60,000 of $100,000 -> $80,000 of $120,000: $100
        bytes32 freeInVault1 = _deposit(0, 10_000);

        uint256[] memory prices = new uint256[](3);
        (prices[0], prices[1], prices[2]) = (1e18, 1e18, 1e18);
        IOmniVaultManager.VaultState[] memory vaults = new IOmniVaultManager.VaultState[](2);
        uint256[] memory balances0 = new uint256[](2);
        (balances0[0], balances0[1]) = (60_000, 40_000);
        uint256[] memory balances1 = new uint256[](3);
        (balances1[0], balances1[1]) = (60_000, 40_000);
        vaults[0] = IOmniVaultManager.VaultState(0, manager.getVaultDetails(0).tokens, balances0);
        vaults[1] = IOmniVaultManager.VaultState(1, manager.getVaultDetails(1).tokens, balances1);

        vm.startPrank(SETTLER);
        manager.finalizeBatch(prices, vaults);
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
        vm.stopPrank();

        IERC20 share1 = IERC20(manager.getVaultDetails(1).shareToken);
        assertEq(shareToken.balanceOf(proposer), SHARES + (9_950 * SHARES) / 100_050, "vault 0");
        assertEq(
            share1.balanceOf(proposer),
            SHARES + (19_900 * SHARES) / 100_100 + (10_000 * SHARES) / 100_100,
            "vault 1"
        );
        inVault0;
        inVault1;
        freeInVault1;
    }

    function test_SkewFee_Paused_RefundsEveryDepositAndMintsNothing() public {
        _setFee(100, 0, 5_000);
        // both would have paid a fee if processed
        bytes32 first = _depositAs(proposer, [uint256(10_000), 0, 0], false);
        bytes32 second = _depositAs(proposer, [uint256(40_000), 5_000, 0], false);
        pauseAfterFinalize = true;
        assertEq(_settle(), 0);
        assertEq(shareToken.totalSupply(), SHARES);
        assertTrue(refunded[first] && refunded[second]);
        assertFalse(succeeded[first] || succeeded[second], "refund also reported as a success");
        assertEq(fees.length, 0);
        assertEq(dispatched.length, 2);
        assertEq(dispatched[0][0], 10_000);
        assertEq(dispatched[1][0], 40_000);
        assertEq(dispatched[1][1], 5_000);
    }

    function test_SkewFee_Paused_RevertIf_ADepositAfterARefundIsProcessed() public {
        _setFee(100, 0, 5_000);
        _depositAs(proposer, [uint256(10_000), 0, 0], false);
        _deposit(10_000, 0);
        pauseAfterFinalize = true;
        settleRevert = abi.encodeWithSignature("EnforcedPause()");
        assertEq(_settle(), 0);
    }

    function testFuzz_SkewFee_NeverMoreThanRateOnTheBaseDeposited(uint256 _base, uint256 _quote, uint16 _feeBps) public {
        _base = bound(_base, 1, 1_000_000);
        _quote = bound(_quote, 0, 1_000_000);
        _feeBps = uint16(bound(_feeBps, 1, 500));
        _setFee(_feeBps, 0, 5_000);
        _deposit(_base, _quote);

        uint256 minted = _settle();
        uint256 full = ((_base + _quote) * SHARES) / 100_000;
        uint256 maxFee = (_base * _feeBps) / 10_000;
        assertLe(minted, full, "fee never adds shares");
        assertGe(
            minted,
            ((_base + _quote - maxFee) * SHARES) / (100_000 + maxFee),
            "fee above the rate on the base deposited"
        );
    }

    // ---- vault with a reward token outside the band ----

    /// @dev Reward only deposits are not allowed, but nothing in the contract rejects one: the settler has to refuse
    ///      it. This pins what the contract does if one is processed.
    function test_SkewFee_RewardToken_OnlyDepositPaysNoFeeIfProcessed() public {
        _setupRewardVault();
        _setFee(100, 0, 5_000);
        // $60,000 base, $40,000 quote, $100,000 reward: vault value $200,000, $20 mints 1e18 shares
        rewardBal = 100_000;
        _deposit(0, 0, 10_000);
        assertEq(_settle(), 500e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_RewardToken_IsLeftOutOfTheMix() public {
        _setupRewardVault();
        _setFee(100, 0, 5_000);
        // base is 30% of the whole vault but 60% of base + quote, so it is over the band. Same $50 fee as the
        // two token vault, the reward balance only changes the share price
        rewardBal = 100_000;
        bytes32 requestId = _deposit(10_000, 0, 0);
        assertEq(_settle(), ((10_000 - 50) * SHARES) / 200_050);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 50);
    }

    function test_SkewFee_RewardToken_MixedDepositPaysOnTheBaseOnly() public {
        _setupRewardVault();
        _setFee(100, 0, 5_000);
        rewardBal = 100_000;
        bytes32 requestId = _deposit(10_000, 0, 20_000);
        assertEq(_settle(), ((30_000 - 50) * SHARES) / 200_050);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 50);
    }

    function test_SkewFee_RewardToken_BatchIsPricedOnAllItsFees() public {
        _setupRewardVault();
        _setFee(100, 0, 5_000);
        // vault value $200,000 with the reward; the band looks at base against base + quote only
        rewardBal = 100_000;
        // $60,000 of $100,000 -> $70,000 of $110,000: $10,000 over the line becomes $15,000 over, fee $50
        bytes32 baseOnly = _deposit(10_000, 0, 0);
        // -> $80,000 of $120,000: $20,000 over, fee $50. The $20,000 of reward pays nothing
        bytes32 baseAndReward = _deposit(10_000, 0, 20_000);
        // -> $80,000 of $130,000: $15,000 over, less than before, free
        bytes32 quoteAndReward = _deposit(0, 10_000, 5_000);
        bytes32 refund = _depositAs(proposer, [uint256(30_000), 0, 30_000], false);
        _settle();

        assertEq(fees.length, 2);
        _assertFee(0, baseOnly, BASE, 50);
        _assertFee(1, baseAndReward, BASE, 50);
        // every deposit is priced against $200,000 plus both fees
        assertEq(mintedOf[baseOnly], (9_950 * SHARES) / 200_100);
        assertEq(mintedOf[baseAndReward], (29_950 * SHARES) / 200_100);
        assertEq(mintedOf[quoteAndReward], (15_000 * SHARES) / 200_100);
        assertTrue(refunded[refund]);
        assertFalse(succeeded[refund], "refund also reported as a success");
        assertEq(dispatched.length, 1);
        assertEq(dispatched[0][0], 30_000);
        assertEq(dispatched[0][1], 30_000);
    }

    // ---- two-sided band, crossing from one side to the other ----

    function test_SkewFee_FromOutsideIntoTheBandIsFree() public {
        _setFee(100, 4_500, 5_500);
        // $40,000 of $100,000: $5,000 below the 45% line. $20,000 of base makes it $60,000 of $120,000: the 55% line
        // is $66,000, so it is now inside the band
        (baseBal, quoteBal) = (40_000, 60_000);
        _deposit(20_000, 0);
        assertEq(_settle(), 2_000e18);
        assertEq(fees.length, 0);
    }

    function test_SkewFee_CrossingToOutsideOnTheOtherSidePaysOnAllOfIt() public {
        _setFee(100, 4_500, 5_500);
        // $5,000 below the 45% line. $60,000 of base makes it $100,000 of $160,000: the 55% line is $88,000, $12,000
        // above. No credit for the $5,000 shortfall removed: 1% of $12,000 is $120
        (baseBal, quoteBal) = (40_000, 60_000);
        bytes32 requestId = _deposit(60_000, 0);
        assertEq(_settle(), (59_880 * SHARES) / 100_120);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 120);
    }

    function test_SkewFee_CrossingPaysTheSameWhenSplit() public {
        _setFee(100, 4_500, 5_500);
        // the deposit above as two requests: the first lands inside the band, the second pays on the $12,000
        (baseBal, quoteBal) = (40_000, 60_000);
        _deposit(30_000, 0);
        bytes32 requestId = _deposit(30_000, 0);
        assertEq(_settle(), (30_000 * SHARES) / 100_120 + (29_880 * SHARES) / 100_120);
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 120);
    }

    // ---- fuzz ----

    /// @dev Value outside the band, the same rule as the contract written independently
    function _outside(uint256 _base, uint256 _total, uint256 _min, uint256 _max) internal pure returns (uint256, bool) {
        uint256 max = (_total * _max) / 10_000;
        uint256 min = (_total * _min) / 10_000;
        if (_base > max) return (_base - max, true);
        return (_base < min ? min - _base : 0, false);
    }

    struct Fuzz {
        uint256 basePrice;
        uint256 baseBal;
        uint256 quoteBal;
        uint256 base;
        uint256 quote;
        uint16 feeBps;
        uint16 minBps;
        uint16 maxBps;
    }

    function _boundFuzz(Fuzz memory f) internal {
        f.basePrice = bound(f.basePrice, 1e15, 1e22);
        f.baseBal = bound(f.baseBal, 0, 1e9);
        f.quoteBal = bound(f.quoteBal, 1, 1e9);
        f.base = bound(f.base, 0, 1_000_000);
        f.quote = bound(f.quote, f.base == 0 ? 1 : 0, 1_000_000);
        f.feeBps = uint16(bound(f.feeBps, 1, 500));
        f.maxBps = uint16(bound(f.maxBps, 0, 10_000));
        f.minBps = uint16(bound(f.minBps, 0, f.maxBps));
        (basePrice, baseBal, quoteBal) = (f.basePrice, f.baseBal, f.quoteBal);
        _setFee(f.feeBps, f.minBps, f.maxBps);
    }

    /// @dev Any vault mix, price, band, rate and deposit: shares and the fee event match the rule exactly
    function testFuzz_SkewFee_MatchesTheRule(Fuzz memory f) public {
        _boundFuzz(f);
        uint256 vaultBase = (f.baseBal * f.basePrice) / 1e18;
        uint256 depositBase = (f.base * f.basePrice) / 1e18;
        (uint256 outsideBefore, bool wasAboveMax) = _outside(vaultBase, vaultBase + f.quoteBal, f.minBps, f.maxBps);
        (uint256 outsideAfter, bool aboveMax) = _outside(
            vaultBase + depositBase,
            vaultBase + f.quoteBal + depositBase + f.quote,
            f.minBps,
            f.maxBps
        );
        if (wasAboveMax != aboveMax) outsideBefore = 0;
        uint256 fee = outsideAfter > outsideBefore ? ((outsideAfter - outsideBefore) * f.feeBps) / 10_000 : 0;

        bytes32 requestId = _deposit(f.base, f.quote);
        uint256 minted = _settle();

        assertEq(minted, ((depositBase + f.quote - fee) * SHARES) / (vaultBase + f.quoteBal + fee), "shares");
        if (fee == 0) {
            assertEq(fees.length, 0, "no fee event");
        } else {
            assertEq(fees.length, 1, "one fee event");
            _assertFee(0, requestId, aboveMax ? BASE : QUOTE, aboveMax ? (fee * 1e18) / f.basePrice : fee);
        }
    }

    /// @dev The fee rule for one deposit, written independently of the contract. Moves the running base value and
    ///      base + quote value on.
    function _ruleFee(
        uint256[2] memory _running,
        uint256 _depositBase,
        uint256 _quote,
        Fuzz memory f
    ) internal pure returns (uint256) {
        (uint256 outsideBefore, bool wasAboveMax) = _outside(_running[0], _running[1], f.minBps, f.maxBps);
        _running[0] += _depositBase;
        _running[1] += _depositBase + _quote;
        (uint256 outsideAfter, bool aboveMax) = _outside(_running[0], _running[1], f.minBps, f.maxBps);
        if (wasAboveMax != aboveMax) outsideBefore = 0;
        return outsideAfter > outsideBefore ? ((outsideAfter - outsideBefore) * f.feeBps) / 10_000 : 0;
    }

    struct Batch {
        bytes32[] ids;
        uint256[] net; // value less fee of each processed deposit
        bool[] processed;
        uint256 vaultUsd;
        uint256 totalFee;
        uint256 totalNet;
    }

    function _user(uint256 _i) internal pure returns (address) {
        return address(uint160(0xA11CE + (_i % 3)));
    }

    /// @dev A batch of up to five deposits from three users, some refunded, into any vault: every processed deposit is
    ///      minted (its value less its own fee) at one price, the vault value plus all the batch's fees, and its shares
    ///      are then worth exactly that
    function testFuzz_SkewFee_Batch_EveryDepositIsWorthItsValueLessItsFee(Fuzz memory f, uint256 _seed) public {
        _boundFuzz(f);
        uint256 n = (_seed % 5) + 1;
        Batch memory b = Batch(new bytes32[](n), new uint256[](n), new bool[](n), 0, 0, 0);
        b.vaultUsd = (f.baseBal * f.basePrice) / 1e18 + f.quoteBal;
        uint256[2] memory running = [(f.baseBal * f.basePrice) / 1e18, b.vaultUsd];

        for (uint256 i = 0; i < n; i++) {
            _seed = uint256(keccak256(abi.encode(_seed)));
            uint256 base = (_seed >> 8) % 1_000_001;
            uint256 quote = (_seed >> 40) % 1_000_001;
            if (base + quote == 0) quote = 1;
            b.processed[i] = (_seed >> 72) % 4 != 0;
            b.ids[i] = _depositAs(_user(i), [base, quote, 0], b.processed[i]);
            if (!b.processed[i]) continue;

            uint256 depositBase = (base * f.basePrice) / 1e18;
            uint256 fee = _ruleFee(running, depositBase, quote, f);
            b.net[i] = depositBase + quote - fee;
            b.totalFee += fee;
            b.totalNet += b.net[i];
        }
        _settle();
        _assertBatch(b);
    }

    function _assertBatch(Batch memory b) internal view {
        uint256 supply = shareToken.totalSupply();
        // vault value after the batch is what it had, plus every deposit: net values plus the fees
        uint256 valueAfter = b.vaultUsd + b.totalNet + b.totalFee;
        uint256[3] memory expectedBalance;
        for (uint256 i = 0; i < b.ids.length; i++) {
            uint256 minted = mintedOf[b.ids[i]];
            if (!b.processed[i]) {
                assertTrue(refunded[b.ids[i]], "refunded");
                assertFalse(succeeded[b.ids[i]], "refund also reported as a success");
                continue;
            }
            assertTrue(succeeded[b.ids[i]] && !refunded[b.ids[i]], "processed");
            assertEq(minted, (b.net[i] * SHARES) / (b.vaultUsd + b.totalFee), "shares");
            assertApproxEqAbs((minted * valueAfter) / supply, b.net[i], 1, "depositor value");
            expectedBalance[i % 3] += minted;
        }
        for (uint256 u = 0; u < 3; u++) {
            assertEq(shareToken.balanceOf(_user(u)), expectedBalance[u], "user balance");
        }
        assertGe((SHARES * valueAfter) / supply, b.vaultUsd + b.totalFee, "holders value");
    }

    /// @dev The fee is at most the rate on the deposit's value, whatever the vault, band and price
    function testFuzz_SkewFee_NeverAboveTheRateOnTheDeposit(Fuzz memory f) public {
        _boundFuzz(f);
        uint256 vaultUsd = (f.baseBal * f.basePrice) / 1e18 + f.quoteBal;
        uint256 depositUsd = (f.base * f.basePrice) / 1e18 + f.quote;
        _deposit(f.base, f.quote);
        uint256 minted = _settle();

        uint256 full = (depositUsd * SHARES) / vaultUsd;
        uint256 maxFee = (depositUsd * f.feeBps) / 10_000;
        uint256 floor = ((depositUsd - maxFee) * SHARES) / (vaultUsd + maxFee);
        assertLe(minted, full, "fee never adds shares");
        assertGe(minted, floor, "fee above the rate on the deposit");
    }

    /// @dev With no minimum a quote deposit is always free, with no maximum a base deposit is always free
    function testFuzz_SkewFee_OneSidedBandNeverChargesTheOtherSide(Fuzz memory f, bool _quoteSide) public {
        _boundFuzz(f);
        if (_quoteSide) {
            _setFee(f.feeBps, 0, f.maxBps);
            f.quote = bound(f.quote, 1, 1_000_000);
            _deposit(0, f.quote);
        } else {
            _setFee(f.feeBps, f.minBps, 10_000);
            f.base = bound(f.base, 1, 1_000_000);
            _deposit(f.base, 0);
        }
        _settle();
        assertEq(fees.length, 0);
    }

    /// @dev Mints for one base deposit and for the same deposit split into two requests in one batch
    function _wholeAndSplit(Fuzz memory f) internal returns (uint256 whole, uint256 split, uint256 tolerance) {
        f.base = bound(f.base, 2, 1_000_000) & ~uint256(1);
        uint256 vaultUsd = (f.baseBal * f.basePrice) / 1e18 + f.quoteBal;

        uint256 snapshot = vm.snapshotState();
        _deposit(f.base, 0);
        whole = _settle();
        // each USD conversion, band line and fee can round by one unit of USD value. A unit of fee also moves the
        // vault value the whole deposit is priced against
        tolerance = (6 * SHARES + 2 * whole) / vaultUsd + 2;

        vm.revertToState(snapshot);
        _deposit(f.base / 2, 0);
        _deposit(f.base / 2, 0);
        split = _settle();
    }

    /// @dev The total fee is the same however a base deposit is split, for any band
    function testFuzz_SkewFee_SplittingDoesNotChangeTheFee(Fuzz memory f) public {
        _boundFuzz(f);
        (uint256 whole, uint256 split, uint256 tolerance) = _wholeAndSplit(f);
        assertApproxEqAbs(whole, split, tolerance, "split changed the fee");
    }

    function test_SetSkewFeeConfig_Stores() public {
        _setFee(10, 4_500, 5_500);
        (uint16 baseTokenId, uint16 quoteTokenId, uint16 feeBps, uint16 minBaseBps, uint16 maxBaseBps) = manager
            .skewFeeConfig(0);
        assertEq(baseTokenId, BASE);
        assertEq(quoteTokenId, QUOTE);
        assertEq(feeBps, 10);
        assertEq(minBaseBps, 4_500);
        assertEq(maxBaseBps, 5_500);
    }

    function test_SetSkewFeeConfig_RevertIf_NotAdmin() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                proposer,
                manager.DEFAULT_ADMIN_ROLE()
            )
        );
        vm.prank(proposer);
        manager.setSkewFeeConfig(0, IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, 10, 0, 5_000));
    }

    function _expectConfigRevert(bytes32 _code, IOmniVaultManager.SkewFeeConfig memory _cfg) internal {
        vm.expectRevert(abi.encodeWithSelector(IOmniVaultManager.OmniVaultError.selector, _code));
        vm.prank(ADMIN);
        manager.setSkewFeeConfig(0, _cfg);
    }

    function test_SetSkewFeeConfig_RevertIf_FeeAboveMax() public {
        _expectConfigRevert("VM-SFTH-01", IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, 501, 0, 5_000));
    }

    function test_SetSkewFeeConfig_RevertIf_BadBand() public {
        _expectConfigRevert("VM-SFBD-01", IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, 10, 5_001, 5_000));
        _expectConfigRevert("VM-SFBD-01", IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, 10, 0, 10_001));
    }

    function test_SetSkewFeeConfig_RevertIf_BatchFinalized() public {
        _finalizeBatch();
        _expectConfigRevert("VM-PBFS-01", IOmniVaultManager.SkewFeeConfig(BASE, QUOTE, 10, 0, 5_000));
    }

    function _updateVault(IOmniVaultManager.VaultDetails memory _details) internal returns (uint16 feeBps) {
        vm.startPrank(ADMIN);
        manager.pauseVault(0);
        manager.updateVaultDetails(0, _details);
        vm.stopPrank();
        (, , feeBps, , ) = manager.skewFeeConfig(0);
    }

    function test_UpdateVaultDetails_NewTokensClearTheSkewFee() public {
        _setFee(10, 0, 5_000);
        IOmniVaultManager.VaultDetails memory details = manager.getVaultDetails(0);
        details.tokens = new uint16[](1);
        details.tokens[0] = QUOTE;
        assertEq(_updateVault(details), 0);
    }

    function test_UpdateVaultDetails_SameTokensKeepTheSkewFee() public {
        _setFee(10, 0, 5_000);
        IOmniVaultManager.VaultDetails memory details = manager.getVaultDetails(0);
        details.executor = address(0xE0);
        assertEq(_updateVault(details), 10);
    }

    function test_SetSkewFeeConfig_RevertIf_BadTokens() public {
        // same token twice, and a token the vault does not hold
        _expectConfigRevert("VM-SFTK-01", IOmniVaultManager.SkewFeeConfig(BASE, BASE, 10, 0, 5_000));
        _expectConfigRevert("VM-SFTK-01", IOmniVaultManager.SkewFeeConfig(BASE, 7, 10, 0, 5_000));
    }

    // --- deposits are charged against the vault left after the batch's withdrawals ---

    function _withdraw(uint256 _shares) internal {
        vm.startPrank(proposer);
        shareToken.approve(address(manager), _shares);
        bytes32 withdrawalId = manager.requestWithdrawal(0, uint208(_shares));
        vm.stopPrank();
        withdrawals.push(IOmniVaultManager.WithdrawalFufillment(withdrawalId, true));
    }

    function test_SkewFee_NoWithdrawal_RoomAbsorbsTheDeposit() public {
        // $45,000 base of $100,000: $10,000 of base brings it to exactly 50%, free
        _setFee(100, 0, 5_000);
        (baseBal, quoteBal) = (45_000, 55_000);
        _deposit(10_000, 0);
        _settle();
        assertEq(fees.length, 0);
    }

    function test_SkewFee_WithdrawalInTheBatch_ShrinksTheRoom() public {
        // same deposit, but 70% of the shares leave in the batch at the vault's ratio: $13,500 base of $30,000 is
        // left, the deposit makes it $23,500 of $40,000, $3,500 over the $20,000 line, 1% is $35
        _setFee(100, 0, 5_000);
        (baseBal, quoteBal) = (45_000, 55_000);
        _withdraw(7_000e18);
        bytes32 requestId = _deposit(10_000, 0);
        _settle();
        assertEq(fees.length, 1);
        _assertFee(0, requestId, BASE, 35);
        // never more than the rate on the deposit's own part outside the band, half of $10,000
        assertLe(fees[0].feeUsd, 50);
        // the withdrawal is still paid from the finalization balances
        assertEq(dispatched[0][0], 31_500);
        assertEq(dispatched[0][1], 38_500);
    }

    function test_SkewFee_WithdrawalInTheBatch_QuoteDepositStaysFree() public {
        _setFee(100, 0, 5_000);
        (baseBal, quoteBal) = (45_000, 55_000);
        _withdraw(7_000e18);
        _deposit(0, 10_000);
        _settle();
        assertEq(fees.length, 0);
    }
}
