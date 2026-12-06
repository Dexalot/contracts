// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin-v5/token/ERC20/extensions/IERC20Metadata.sol";
import "../interfaces/IAaveV4Hub.sol";
import "../interfaces/IAaveV4Spoke.sol";

/**
 * @title MockAaveV4Hub
 * @notice Simulates Aave V4 centralized Liquidity Hub holding underlying asset reserves
 */
contract MockAaveV4Hub is IAaveV4Hub {
    using SafeERC20 for IERC20;

    uint16 public nextAssetId = 1;
    mapping(uint16 => address) public assetTokens;
    mapping(address => uint16) public tokenToAssetId;
    mapping(uint16 => uint256) public liquidityOverride;
    mapping(uint16 => bool) public hasLiquidityOverride;
    mapping(uint16 => uint256) public transferShortfall;

    function registerAsset(address token) external returns (uint16 assetId) {
        assetId = tokenToAssetId[token];
        if (assetId == 0) {
            assetId = nextAssetId++;
            assetTokens[assetId] = token;
            tokenToAssetId[token] = assetId;
        }
    }

    function setLiquidityOverride(uint16 assetId, bool enabled, uint256 amount) external {
        hasLiquidityOverride[assetId] = enabled;
        liquidityOverride[assetId] = amount;
    }

    function setTransferShortfall(uint16 assetId, uint256 shortfall) external {
        transferShortfall[assetId] = shortfall;
    }

    function getAssetLiquidity(uint256 assetId) public view override returns (uint256) {
        uint16 id = uint16(assetId);
        if (hasLiquidityOverride[id]) {
            return liquidityOverride[id];
        }
        address token = assetTokens[id];
        if (token == address(0)) return 0;
        return IERC20(token).balanceOf(address(this));
    }

    function getLiquidity(uint16 assetId) external view returns (uint256) {
        return getAssetLiquidity(assetId);
    }

    function transferOut(uint16 assetId, address to, uint256 amount) external {
        address token = assetTokens[assetId];
        require(token != address(0), "MockAaveV4Hub: unknown asset");
        uint256 shortfall = transferShortfall[assetId];
        uint256 actualAmount = amount > shortfall ? amount - shortfall : 0;
        if (actualAmount > 0) {
            IERC20(token).safeTransfer(to, actualAmount);
        }
    }
}

/**
 * @title MockAaveV4Spoke
 * @notice Simulates Aave V4 Spoke (`supply`, `withdraw`, `getReserve`, `getUserSuppliedAssets`) and yield accrual
 */
contract MockAaveV4Spoke is IAaveV4Spoke {
    using SafeERC20 for IERC20;

    MockAaveV4Hub public immutable hub;
    Reserve[] private _reserves;
    mapping(address => uint256) public tokenToReserveId;
    mapping(address => bool) public hasReserve;

    // reserveId => user => supplied underlying balance (principal + accrued yield)
    mapping(uint256 => mapping(address => uint256)) public userSupplied;
    // Optional test hooks for rounding / share-burn simulation
    mapping(uint256 => uint256) public supplyTruncation;
    mapping(uint256 => uint256) public burnExtraOnWithdraw;
    mapping(uint256 => bool) public revertFiniteWithdraw;
    uint8 private constant PAUSED_MASK = 0x01;
    uint8 private constant FROZEN_MASK = 0x02;
    uint8 private constant BORROWABLE_MASK = 0x04;

    constructor(address _hub) {
        hub = MockAaveV4Hub(_hub);
    }

    function initReserve(address underlying) external returns (uint256 reserveId) {
        require(!hasReserve[underlying], "MockAaveV4Spoke: reserve exists");
        uint16 assetId = hub.registerAsset(underlying);
        uint8 dec = IERC20Metadata(underlying).decimals();

        reserveId = _reserves.length;
        _reserves.push(
            Reserve({
                underlying: underlying,
                hub: IAaveV4Hub(address(hub)),
                assetId: assetId,
                decimals: dec,
                dynamicConfigKey: 0,
                collateralRisk: 0,
                flags: BORROWABLE_MASK
            })
        );
        tokenToReserveId[underlying] = reserveId;
        hasReserve[underlying] = true;
    }

    function setReserveStatus(uint256 reserveId, bool paused, bool frozen) external {
        uint8 flags = _reserves[reserveId].flags & ~(PAUSED_MASK | FROZEN_MASK);
        if (paused) flags |= PAUSED_MASK;
        if (frozen) flags |= FROZEN_MASK;
        _reserves[reserveId].flags = flags;
    }

    function setReserveHub(uint256 reserveId, address newHub) external {
        _reserves[reserveId].hub = IAaveV4Hub(newHub);
    }

    function setSupplyTruncation(uint256 reserveId, uint256 truncation) external {
        supplyTruncation[reserveId] = truncation;
    }

    function setBurnExtraOnWithdraw(uint256 reserveId, uint256 extra) external {
        burnExtraOnWithdraw[reserveId] = extra;
    }

    function setRevertFiniteWithdraw(uint256 reserveId, bool enabled) external {
        revertFiniteWithdraw[reserveId] = enabled;
    }

    function getReserveCount() external view override returns (uint256) {
        return _reserves.length;
    }

    function getReserve(uint256 reserveId) external view override returns (Reserve memory) {
        return _reserves[reserveId];
    }

    function getUserSuppliedAssets(uint256 reserveId, address user) external view override returns (uint256) {
        return userSupplied[reserveId][user];
    }

    function supply(
        uint256 reserveId,
        uint256 amount,
        address onBehalfOf
    ) external override returns (uint256 shares, uint256 suppliedAmount) {
        Reserve memory res = _reserves[reserveId];
        require(
            res.underlying != address(0) && (res.flags & (PAUSED_MASK | FROZEN_MASK)) == 0,
            "MockAaveV4Spoke: invalid reserve"
        );

        IERC20(res.underlying).safeTransferFrom(msg.sender, address(hub), amount);

        uint256 trunc = supplyTruncation[reserveId];
        suppliedAmount = amount > trunc ? amount - trunc : 0;
        shares = suppliedAmount;
        userSupplied[reserveId][onBehalfOf] += suppliedAmount;
    }

    function withdraw(
        uint256 reserveId,
        uint256 amount,
        address onBehalfOf
    ) external override returns (uint256 shares, uint256 withdrawnAmount) {
        require(msg.sender == onBehalfOf, "MockAaveV4Spoke: unauthorized");
        Reserve memory res = _reserves[reserveId];
        require(res.underlying != address(0) && (res.flags & PAUSED_MASK) == 0, "MockAaveV4Spoke: invalid reserve");

        uint256 avail = userSupplied[reserveId][onBehalfOf];
        if (revertFiniteWithdraw[reserveId] && amount != type(uint256).max) {
            revert("MockAaveV4Spoke: share burn ceil rounding");
        }
        withdrawnAmount = amount == type(uint256).max ? avail : amount;
        require(avail >= withdrawnAmount, "MockAaveV4Spoke: insufficient supply");

        uint256 totalDebit = withdrawnAmount + burnExtraOnWithdraw[reserveId];
        userSupplied[reserveId][onBehalfOf] = avail > totalDebit ? avail - totalDebit : 0;
        shares = withdrawnAmount;

        hub.transferOut(res.assetId, msg.sender, withdrawnAmount);
    }

    function accrueYield(address underlying, address account, uint256 yieldAmount) external {
        require(hasReserve[underlying], "MockAaveV4Spoke: unknown reserve");
        uint256 reserveId = tokenToReserveId[underlying];
        IERC20(underlying).safeTransferFrom(msg.sender, address(hub), yieldAmount);
        userSupplied[reserveId][account] += yieldAmount;
    }
}
