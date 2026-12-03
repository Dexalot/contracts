// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-upgradeable-v5/access/AccessControlUpgradeable.sol";

abstract contract InstOVWallet is AccessControlUpgradeable {
    address public immutable institutionalOwner;
    address public portfolio;

    // Storage gap for upgradability
    bytes32[50] private __gap;

    constructor(address _institutionalOwner) {
        institutionalOwner = _institutionalOwner;

        _disableInitializers();
    }

    /**
     * @notice Allows the contract to receive native currency
     */
    receive() external payable {}

    /**
     * @notice Sets the portfolio contract address
     * @param _portfolio The address of the portfolio contract
     */
    function setPortfolio(address _portfolio) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_portfolio != address(0), "VW-SAZ-01");
        portfolio = _portfolio;
    }
}
