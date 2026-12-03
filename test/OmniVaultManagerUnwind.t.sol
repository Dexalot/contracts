// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {OmniVaultManagerTest} from "test/OmniVaultManager.t.sol";
import {Vm} from "forge-std/Vm.sol";
import {IOmniVaultManager} from "contracts/interfaces/IOmniVaultManager.sol";

// unwindBatch cannot strand a finalized batch, and its delay runs from the first request of the batch
contract OmniVaultManagerUnwindTest is OmniVaultManagerTest {
    address internal constant ANYONE = address(0xA11CE);

    IOmniVaultManager.DepositFufillment[] internal deposits;
    IOmniVaultManager.WithdrawalFufillment[] internal noWithdrawals;

    function _status(uint256 _batchId) internal view returns (IOmniVaultManager.BatchStatus status) {
        (, status, , , ) = manager.completedBatches(_batchId);
    }

    function _deposit() internal {
        (uint16[] memory tokens, uint256[] memory amounts, bytes32 reqId) = test_RequestDeposit_Success();
        deposits.push(IOmniVaultManager.DepositFufillment(reqId, true, tokens, amounts));
    }

    function _unwind(bytes32 _expectedError) internal {
        if (_expectedError != 0) {
            vm.expectRevert(abi.encodeWithSelector(IOmniVaultManager.OmniVaultError.selector, _expectedError));
        }
        vm.prank(ANYONE);
        manager.unwindBatch(deposits, noWithdrawals);
    }

    function test_Unwind_RevertIf_PreviousBatchFinalized_ThenItStillSettles() public {
        _deposit();
        (uint256[] memory prices, IOmniVaultManager.VaultState[] memory vaults) = _finalizeBatch(); // batch 1

        // within the reclaim delay of batch 1's finalization, neither batch can be unwound
        vm.warp(block.timestamp + RECLAIM_DELAY - 1);
        vm.prank(ANYONE);
        vm.expectRevert(abi.encodeWithSelector(IOmniVaultManager.OmniVaultError.selector, bytes32("VM-PBFS-01")));
        manager.unwindBatch(deposits, noWithdrawals);
        assertEq(manager.currentBatchId(), 2);

        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, noWithdrawals);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.SETTLED));
    }

    /// @dev Finalizes batch 1 holding one deposit and one withdrawal, then lets the reclaim delay pass unsettled
    function _stuckBatch() internal returns (IOmniVaultManager.WithdrawalFufillment[] memory withdrawals) {
        _deposit();
        (bytes32 withdrawalId, ) = test_RequestWithdrawal_Success();
        withdrawals = new IOmniVaultManager.WithdrawalFufillment[](1);
        withdrawals[0] = IOmniVaultManager.WithdrawalFufillment(withdrawalId, true);
        _finalizeBatch(); // batch 1
        vm.warp(block.timestamp + RECLAIM_DELAY);
    }

    function test_Unwind_StuckFinalizedBatch_AnyoneUnwindsIt_ThenTheNextBatchFinalizes() public {
        uint256 sharesBefore = shareToken.balanceOf(proposer);
        IOmniVaultManager.WithdrawalFufillment[] memory withdrawals = _stuckBatch();
        bytes32 depositId = deposits[0].depositRequestId;

        vm.prank(ANYONE);
        manager.unwindBatch(deposits, withdrawals);

        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.UNWOUND), "batch 1 unwound");
        assertEq(manager.currentBatchId(), 2, "the current batch is left as it is");
        assertEq(shareToken.balanceOf(proposer), sharesBefore, "withdrawal shares returned");
        (IOmniVaultManager.RequestStatus status, , ) = manager.transferRequests(depositId);
        assertEq(uint8(status), 0, "deposit request cleared");

        // the settler can no longer settle it, and the next batch finalizes as usual
        vm.prank(SETTLER);
        vm.expectRevert(abi.encodeWithSelector(IOmniVaultManager.OmniVaultError.selector, bytes32("VM-BSNF-01")));
        manager.bulkSettleState(new uint256[](0), new IOmniVaultManager.VaultState[](0), deposits, withdrawals);
        _finalizeBatch(); // batch 2
        assertEq(uint8(_status(2)), uint8(IOmniVaultManager.BatchStatus.FINALIZED));
    }

    function test_Unwind_StuckFinalizedBatch_RevertIf_NotItsRequests() public {
        IOmniVaultManager.WithdrawalFufillment[] memory withdrawals = _stuckBatch();
        vm.prank(ANYONE);
        vm.expectRevert(abi.encodeWithSelector(IOmniVaultManager.OmniVaultError.selector, bytes32("VM-DHMR-01")));
        manager.unwindBatch(new IOmniVaultManager.DepositFufillment[](0), withdrawals);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.FINALIZED));
    }

    function test_Unwind_StuckFinalizedBatch_WhilePaused_ReturnsWithdrawalShares() public {
        uint256 sharesBefore = shareToken.balanceOf(proposer);
        (bytes32 withdrawalId, ) = test_RequestWithdrawal_Success();
        IOmniVaultManager.WithdrawalFufillment[] memory withdrawals = new IOmniVaultManager.WithdrawalFufillment[](1);
        withdrawals[0] = IOmniVaultManager.WithdrawalFufillment(withdrawalId, true);
        _finalizeBatch(); // batch 1
        vm.prank(ADMIN);
        manager.pause();
        vm.warp(block.timestamp + RECLAIM_DELAY);

        vm.prank(ANYONE);
        manager.unwindBatch(deposits, withdrawals);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.UNWOUND));
        assertEq(shareToken.balanceOf(proposer), sharesBefore, "withdrawal shares returned while paused");
    }

    // ---- paused: nothing is priced or minted, requests can only be handed back ----

    function test_Paused_FinalizeBatchReverts() public {
        _deposit();
        vm.prank(ADMIN);
        manager.pause();
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vm.prank(SETTLER);
        manager.finalizeBatch(new uint256[](2), new IOmniVaultManager.VaultState[](0));
    }

    /// @dev Finalizes a batch holding one deposit and one withdrawal, then pauses
    function _finalizeThenPause()
        internal
        returns (
            uint256[] memory prices,
            IOmniVaultManager.VaultState[] memory vaults,
            IOmniVaultManager.WithdrawalFufillment[] memory withdrawals
        )
    {
        _deposit();
        (bytes32 withdrawalId, ) = test_RequestWithdrawal_Success();
        withdrawals = new IOmniVaultManager.WithdrawalFufillment[](1);
        withdrawals[0] = IOmniVaultManager.WithdrawalFufillment(withdrawalId, true);
        (prices, vaults) = _finalizeBatch();
        vm.prank(ADMIN);
        manager.pause();
    }

    function test_Paused_SettleRevertsIfADepositIsProcessed() public {
        (
            uint256[] memory prices,
            IOmniVaultManager.VaultState[] memory vaults,
            IOmniVaultManager.WithdrawalFufillment[] memory withdrawals
        ) = _finalizeThenPause();
        withdrawals[0].process = false;

        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
    }

    function test_Paused_SettleRevertsIfAWithdrawalIsProcessed() public {
        (
            uint256[] memory prices,
            IOmniVaultManager.VaultState[] memory vaults,
            IOmniVaultManager.WithdrawalFufillment[] memory withdrawals
        ) = _finalizeThenPause();
        deposits[0].process = false;

        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
    }

    function test_Paused_SettleRefundsAFinalizedBatch_ThenTheNextBatchUnwinds() public {
        uint256 sharesBefore = shareToken.balanceOf(proposer);
        _deposit();
        (bytes32 withdrawalId, ) = test_RequestWithdrawal_Success();
        IOmniVaultManager.WithdrawalFufillment[] memory withdrawals = new IOmniVaultManager.WithdrawalFufillment[](1);
        withdrawals[0] = IOmniVaultManager.WithdrawalFufillment(withdrawalId, false);
        deposits[0].process = false;
        (uint256[] memory prices, IOmniVaultManager.VaultState[] memory vaults) = _finalizeBatch(); // batch 1

        // a request made after the finalize and before the pause sits in batch 2
        (uint16[] memory tokens, uint256[] memory amounts, bytes32 lateId) = test_RequestDeposit_Success();
        vm.prank(ADMIN);
        manager.pause();

        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, withdrawals);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.SETTLED));
        assertEq(shareToken.balanceOf(proposer), sharesBefore, "withdrawal shares returned, none minted");

        delete deposits;
        deposits.push(IOmniVaultManager.DepositFufillment(lateId, true, tokens, amounts));
        vm.warp(block.timestamp + RECLAIM_DELAY);
        _unwind(0);
        assertEq(uint8(_status(2)), uint8(IOmniVaultManager.BatchStatus.UNWOUND));
    }

    function test_Unwind_DelayRunsFromTheFirstRequestAfterAQuietDay() public {
        vm.warp(block.timestamp + RECLAIM_DELAY + 1); // no requests, nothing finalized
        _deposit();
        _unwind("VM-RCNP-01");

        vm.warp(block.timestamp + RECLAIM_DELAY);
        _unwind(0);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.UNWOUND));
    }

    function test_Unwind_LaterRequestsDoNotRestartTheDelay() public {
        _deposit();
        vm.warp(block.timestamp + RECLAIM_DELAY - 1);
        _deposit();
        _unwind("VM-RCNP-01");

        vm.warp(block.timestamp + 1);
        _unwind(0);
        assertEq(uint8(_status(1)), uint8(IOmniVaultManager.BatchStatus.UNWOUND));
    }

    // ---- events that move no tokens keep their shape ----

    bytes32 internal constant REQUEST_UPDATE_SIG =
        keccak256("TransferRequestUpdate(bytes32,uint256,address,uint8,uint16[],uint256[])");

    /// @dev Status, token ids and amounts of the only TransferRequestUpdate in the recorded logs
    function _onlyUpdate()
        internal
        returns (IOmniVaultManager.RequestStatus status, uint16[] memory tokenIds, uint256[] memory amounts)
    {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == REQUEST_UPDATE_SIG) {
                (status, tokenIds, amounts) = abi.decode(
                    logs[i].data,
                    (IOmniVaultManager.RequestStatus, uint16[], uint256[])
                );
                found++;
            }
        }
        assertEq(found, 1, "one update");
    }

    function test_Events_WithdrawalRequestedThenReturned() public {
        vm.startPrank(proposer);
        shareToken.approve(address(manager), 10);
        vm.recordLogs();
        bytes32 withdrawalId = manager.requestWithdrawal(0, 10);
        vm.stopPrank();
        (IOmniVaultManager.RequestStatus status, uint16[] memory tokenIds, uint256[] memory amounts) = _onlyUpdate();
        assertEq(uint8(status), uint8(IOmniVaultManager.RequestStatus.WITHDRAWAL_REQUESTED));
        assertEq(tokenIds.length, 0, "requested: no tokens");
        assertEq(amounts.length, 1, "requested: the shares");
        assertEq(amounts[0], 10);

        IOmniVaultManager.WithdrawalFufillment[] memory withdrawals = new IOmniVaultManager.WithdrawalFufillment[](1);
        withdrawals[0] = IOmniVaultManager.WithdrawalFufillment(withdrawalId, true);
        vm.warp(block.timestamp + RECLAIM_DELAY);
        vm.recordLogs();
        vm.prank(ANYONE);
        manager.unwindBatch(deposits, withdrawals);
        (status, tokenIds, amounts) = _onlyUpdate();
        assertEq(uint8(status), uint8(IOmniVaultManager.RequestStatus.WITHDRAWAL_FAILED));
        assertEq(tokenIds.length, 0, "returned: no tokens");
        assertEq(amounts.length, 0, "returned: no amounts");
    }

    function test_Events_DepositSuccessCarriesTheShares() public {
        _deposit();
        (uint256[] memory prices, IOmniVaultManager.VaultState[] memory vaults) = _finalizeBatch();
        uint256 sharesBefore = shareToken.balanceOf(proposer);
        vm.recordLogs();
        vm.prank(SETTLER);
        manager.bulkSettleState(prices, vaults, deposits, noWithdrawals);
        (IOmniVaultManager.RequestStatus status, uint16[] memory tokenIds, uint256[] memory amounts) = _onlyUpdate();
        assertEq(uint8(status), uint8(IOmniVaultManager.RequestStatus.DEPOSIT_SUCCESS));
        assertEq(tokenIds.length, 0, "success: no tokens");
        assertEq(amounts.length, 1, "success: the shares");
        assertEq(amounts[0], shareToken.balanceOf(proposer) - sharesBefore, "shares minted");
    }
}
