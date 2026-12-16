// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";

/**
 * @title IBenqiComptroller
 * @notice Minimal interface for BENQI Comptroller liquidity-mining reward claims
 */
interface IBenqiComptroller {
    // rewardType: 0 = QI, 1 = AVAX
    function claimReward(uint8 rewardType, address holder) external;
    function claimReward(uint8 rewardType, address holder, address[] calldata qiTokens) external;
}

/**
 * @title IQiToken
 * @notice Minimal interface for BENQI ERC-20 lending markets (Compound v2 fork)
 */
interface IQiToken is IERC20 {
    function mint(uint256 mintAmount) external returns (uint256);
    function redeemUnderlying(uint256 redeemAmount) external returns (uint256);
    function underlying() external view returns (address);
    function balanceOfUnderlying(address owner) external returns (uint256);
    function getCash() external view returns (uint256);
}

/**
 * @title IQiAvax
 * @notice Minimal interface for BENQI's native AVAX lending market (`qiAVAX`)
 */
interface IQiAvax {
    function mint() external payable;
}
