// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.17;

/**
 * @title PortfolioErrors
 * @notice Human-readable custom errors specific to Portfolio, PortfolioMain, and PortfolioSub.
 */
library PortfolioErrors {
    // Role & Bridge Guards
    error UseSetPortfolioBridge();

    // Deposits, Withdrawals & Balances
    error DepositsPaused();
    error SameOriginAndDestination();
    error InsufficientAvailableBalance();
    error InsufficientFeeCoverage();
    error InsufficientGasTankBalance();
    error DepositBelowMinimum();
    error WithdrawBelowMinimum();
    error InsufficientNativeBridgeFee();
    error AccountBanned();
    error AuctionNotFinalized();
    error NativeDepositsNotSupported();
    error AirdropRequiresPositivePayout();

    // Token & Bridge Configuration
    error InvalidGasSwapRatio();
    error ZeroDecimalsNotAllowed();
    error TokenSymbolMismatch();
    error TokenDecimalsMismatch();
    error UnsupportedTransactionType();
    error InvalidMinDepositMultiplier();
    error InvalidBridgeParamDecimals();
    error InvalidMultiplier();

    // Yield Adapter Liquidity
    error YieldWithdrawalShortfall();
}
