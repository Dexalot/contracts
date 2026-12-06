// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/**
 * @title IAaveV4Hub
 * @notice Minimal canonical Aave V4 IHubBase interface for querying available asset liquidity
 */
interface IAaveV4Hub {
    /**
     * @notice Returns the unborrowed liquid cash currently held by the Hub for `assetId`
     * @param assetId Hub asset identifier associated with a Spoke reserve
     * @return uint256 Available underlying liquidity in the Hub
     */
    function getAssetLiquidity(uint256 assetId) external view returns (uint256);
}
