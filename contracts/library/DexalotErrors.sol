// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.17;

/**
 * @title DexalotErrors
 * @notice Shared human-readable custom errors reused across Dexalot contracts.
 */
library DexalotErrors {
    // Access Control & Authorization
    error OnlyAdmin();
    error UnauthorizedCaller();
    error UnauthorizedSender();
    error CannotRemoveLastAdmin();

    // Common Validation
    error ZeroAddress();
    error ZeroAmount();
    error ArrayLengthMismatch();
    error UnknownFunction();

    // Token & Transfer Primitives
    error TokenNotSupported();
    error TokenAlreadyExists();
    error NonZeroBalance();
    error NativeTransferFailed();
    error NativeRefundFailed();
    error InsufficientBalance();
}
