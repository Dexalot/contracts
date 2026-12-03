// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/**
 * @title UniswapX reactor types and interfaces
 * @notice Mirrors UniswapX src/base/ReactorStructs.sol, IReactor and IReactorCallback. Field order must match for ABI
 *         encoding of signed orders and decoding of reactor callbacks.
 */

struct OrderInfo {
    address reactor;
    address swapper;
    uint256 nonce;
    uint256 deadline;
    address additionalValidationContract;
    bytes additionalValidationData;
}

struct InputToken {
    address token;
    uint256 amount;
    uint256 maxAmount;
}

struct OutputToken {
    address token;
    uint256 amount;
    address recipient;
}

struct ResolvedOrder {
    OrderInfo info;
    InputToken input;
    OutputToken[] outputs;
    bytes sig;
    bytes32 hash;
}

struct SignedOrder {
    bytes order;
    bytes sig;
}

interface IUniswapXReactor {
    function executeWithCallback(SignedOrder calldata order, bytes calldata callbackData) external payable;
}

interface IUniswapXReactorCallback {
    function reactorCallback(ResolvedOrder[] calldata resolvedOrders, bytes calldata callbackData) external;
}
