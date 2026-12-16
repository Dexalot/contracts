// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "../interfaces/IAaveV3Interfaces.sol";

/**
 * @title MockPoolAddressesProvider
 * @notice Simulates Aave V3 PoolAddressesProvider for testing AaveYieldAdapter initialization
 */
contract MockPoolAddressesProvider is IPoolAddressesProvider {
    address private _pool;
    mapping(bytes32 => address) private _addresses;

    constructor(address pool_, address incentivesController_) {
        _pool = pool_;
        if (incentivesController_ != address(0)) {
            _addresses[keccak256("INCENTIVES_CONTROLLER")] = incentivesController_;
        }
    }

    function setPool(address pool_) external {
        _pool = pool_;
    }

    function setAddress(bytes32 id, address newAddress) external {
        _addresses[id] = newAddress;
    }

    function getPool() external view override returns (address) {
        return _pool;
    }

    function getAddress(bytes32 id) external view override returns (address) {
        return _addresses[id];
    }
}
