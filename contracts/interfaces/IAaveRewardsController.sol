// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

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
