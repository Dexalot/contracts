// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/**
 * @title IPoolAddressesProvider
 * @notice Minimal interface for Aave V3 PoolAddressesProvider registry
 */
interface IPoolAddressesProvider {
    function getPool() external view returns (address);
    function getAddress(bytes32 id) external view returns (address);
}

/**
 * @title IAaveV3Pool
 * @notice Minimal canonical Aave V3 IPool interface for supply, withdrawal, and reserve lookup
 */
interface IAaveV3Pool {
    struct ReserveConfigurationMap {
        uint256 data;
    }

    struct ReserveData {
        ReserveConfigurationMap configuration;
        uint128 liquidityIndex;
        uint128 currentLiquidityRate;
        uint128 variableBorrowIndex;
        uint128 currentVariableBorrowRate;
        uint128 currentStableBorrowRate;
        uint40 lastUpdateTimestamp;
        uint16 id;
        address aTokenAddress;
        address stableDebtTokenAddress;
        address variableDebtTokenAddress;
        address interestRateStrategyAddress;
        uint128 accruedToTreasury;
        uint128 unbacked;
        uint128 isolationModeTotalDebt;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function getReserveData(address asset) external view returns (ReserveData memory);
    function getConfiguration(address asset) external view returns (ReserveConfigurationMap memory);
    function getVirtualUnderlyingBalance(address asset) external view returns (uint128);
}

/**
 * @title IAaveRewardsController
 * @notice Minimal interface for Aave V3 RewardsController liquidity-mining incentive claims
 */
interface IAaveRewardsController {
    /**
     * @notice Claims all rewards for a user across all given `aToken` assets and sends them to `to`
     * @param assets Array of `aToken` addresses to claim incentives from
     * @param to Destination address receiving the claimed rewards
     * @return rewardsList List of reward token addresses claimed
     * @return claimedAmounts Corresponding amounts claimed for each reward token
     */
    function claimAllRewards(
        address[] calldata assets,
        address to
    ) external returns (address[] memory rewardsList, uint256[] memory claimedAmounts);

    function claimRewards(
        address[] calldata assets,
        uint256 amount,
        address to,
        address reward
    ) external returns (uint256);
}
