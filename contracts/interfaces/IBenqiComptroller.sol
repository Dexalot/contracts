// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.30;

interface IBenqiComptroller {
    // rewardType: 0 = QI, 1 = AVAX
    function claimReward(uint8 rewardType, address holder) external;
    function claimReward(uint8 rewardType, address holder, address[] calldata qiTokens) external;
}
