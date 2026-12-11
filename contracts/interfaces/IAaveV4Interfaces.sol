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

/**
 * @title IAaveV4Spoke
 * @notice Minimal canonical Aave V4 ISpoke interface for supply, withdrawal, reserve lookup, and user position queries
 */
interface IAaveV4Spoke {
    /// @dev Matches canonical Aave V4 `ISpoke.Reserve` ABI layout (`ReserveFlags` is `uint8` bitmask:
    /// bit 0 = paused, bit 1 = frozen, bit 2 = borrowable, bit 3 = liquidatable, bit 4 = receiveSharesEnabled)
    struct Reserve {
        address underlying;
        IAaveV4Hub hub;
        uint16 assetId;
        uint8 decimals;
        uint24 dynamicConfigKey;
        uint24 collateralRisk;
        uint8 flags;
    }

    /**
     * @notice Supplies `amount` of the reserve's underlying asset into the Spoke on behalf of `onBehalfOf`
     * @param reserveId Sequential reserve identifier within the Spoke
     * @param amount Amount of underlying tokens to supply
     * @param onBehalfOf Address credited with the supplied shares
     * @return shares Amount of supply shares minted
     * @return suppliedAmount Actual underlying amount supplied
     */
    function supply(
        uint256 reserveId,
        uint256 amount,
        address onBehalfOf
    ) external returns (uint256 shares, uint256 suppliedAmount);

    /**
     * @notice Withdraws up to `amount` of the reserve's underlying asset from `onBehalfOf`'s position
     * @dev Transfers withdrawn underlying directly to `msg.sender` (when `onBehalfOf == address(this)`)
     * @param reserveId Sequential reserve identifier within the Spoke
     * @param amount Requested underlying amount to withdraw (`type(uint256).max` for full position)
     * @param onBehalfOf Address whose supply position is reduced
     * @return shares Amount of supply shares burned
     * @return withdrawnAmount Actual underlying amount withdrawn
     */
    function withdraw(
        uint256 reserveId,
        uint256 amount,
        address onBehalfOf
    ) external returns (uint256 shares, uint256 withdrawnAmount);

    /**
     * @notice Returns total number of reserves registered on this Spoke
     */
    function getReserveCount() external view returns (uint256);

    /**
     * @notice Returns reserve configuration & Hub mapping for `reserveId`
     */
    function getReserve(uint256 reserveId) external view returns (Reserve memory);

    /**
     * @notice Returns `user`'s current supplied underlying value (principal + accrued interest) for `reserveId`
     */
    function getUserSuppliedAssets(uint256 reserveId, address user) external view returns (uint256);
}
