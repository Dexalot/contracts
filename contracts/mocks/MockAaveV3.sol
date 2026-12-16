// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "../interfaces/IAaveV3Interfaces.sol";
import "./MockToken.sol";

contract MockAToken is MockToken {
    address public immutable pool;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) MockToken(name_, symbol_, decimals_) {
        pool = msg.sender;
    }

    function approveUnderlying(address asset) external {
        require(msg.sender == pool, "MockAToken: only pool");
        IERC20(asset).approve(pool, type(uint256).max);
    }
}

/**
 * @title MockAaveV3Pool
 * @notice Simulates canonical Aave V3 IPool (`supply`, `withdraw`, `getReserveData`) and rebasing yield accrual
 */
contract MockAaveV3Pool is IAaveV3Pool {
    using SafeERC20 for IERC20;

    uint256 private constant PAUSED_MASK = 1 << 60;

    mapping(address => address) public reserveATokens;
    mapping(address => uint256) public burnExtraOnWithdraw;
    mapping(address => uint256) public reserveConfigData;
    // sent straight to the aToken, Aave leaves it out of the virtual balance
    mapping(address => uint256) public donatedUnderlying;

    function setDonatedUnderlying(address asset, uint256 amount) external {
        donatedUnderlying[asset] = amount;
    }

    function setBurnExtraOnWithdraw(address asset, uint256 extra) external {
        burnExtraOnWithdraw[asset] = extra;
    }

    function setReservePaused(address asset, bool paused) external {
        if (paused) {
            reserveConfigData[asset] |= PAUSED_MASK;
        } else {
            reserveConfigData[asset] &= ~PAUSED_MASK;
        }
    }

    function initReserve(
        address asset,
        string memory aName,
        string memory aSymbol,
        uint8 decimals_
    ) external returns (address) {
        MockAToken aToken = new MockAToken(aName, aSymbol, decimals_);
        aToken.approveUnderlying(asset);
        reserveATokens[asset] = address(aToken);
        return address(aToken);
    }

    function getReserveData(address asset) external view override returns (ReserveData memory data) {
        data.configuration.data = reserveConfigData[asset];
        data.aTokenAddress = reserveATokens[asset];
    }

    function getVirtualUnderlyingBalance(address asset) external view override returns (uint128) {
        return uint128(IERC20(asset).balanceOf(reserveATokens[asset]) - donatedUnderlying[asset]);
    }

    function getConfiguration(address asset) external view override returns (ReserveConfigurationMap memory cfg) {
        cfg.data = reserveConfigData[asset];
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external override {
        address aToken = reserveATokens[asset];
        require(aToken != address(0), "MockAaveV3Pool: unsupported asset");

        IERC20(asset).safeTransferFrom(msg.sender, aToken, amount);
        MockToken(aToken).mint(onBehalfOf, amount);
    }

    function withdraw(address asset, uint256 amount, address to) external override returns (uint256) {
        address aToken = reserveATokens[asset];
        require(aToken != address(0), "MockAaveV3Pool: unsupported asset");

        uint256 userBal = IERC20(aToken).balanceOf(msg.sender);
        if (amount == type(uint256).max) {
            MockToken(aToken).burn(msg.sender, userBal);
            IERC20(asset).safeTransferFrom(aToken, to, userBal);
            return userBal;
        }

        MockToken(aToken).burn(msg.sender, amount + burnExtraOnWithdraw[asset]);
        IERC20(asset).safeTransferFrom(aToken, to, amount);
        return amount;
    }

    function accrueYield(address asset, address account, uint256 yieldAmount) external {
        address aToken = reserveATokens[asset];
        require(aToken != address(0), "MockAaveV3Pool: unsupported asset");

        IERC20(asset).safeTransferFrom(msg.sender, aToken, yieldAmount);
        MockToken(aToken).mint(account, yieldAmount);
    }
}

/**
 * @title MockAaveRewardsController
 * @notice Simulates Aave V3 RewardsController (`claimAllRewards` and `claimRewards`) for testing
 */
contract MockAaveRewardsController is IAaveRewardsController {
    using SafeERC20 for IERC20;

    mapping(address => mapping(address => uint256)) public accrued;
    address[] private _rewardTokens;
    mapping(address => bool) private _knownReward;

    function setRewardBalance(address user, address reward, uint256 amount) external {
        accrued[user][reward] = amount;
        if (!_knownReward[reward]) {
            _knownReward[reward] = true;
            _rewardTokens.push(reward);
        }
    }

    function claimAllRewards(
        address[] calldata,
        address to
    ) external override returns (address[] memory rewardsList, uint256[] memory claimedAmounts) {
        uint256 len = _rewardTokens.length;
        rewardsList = new address[](len);
        claimedAmounts = new uint256[](len);
        for (uint256 i = 0; i < len; ++i) {
            address r = _rewardTokens[i];
            uint256 amt = accrued[msg.sender][r];
            rewardsList[i] = r;
            claimedAmounts[i] = amt;
            if (amt > 0) {
                accrued[msg.sender][r] = 0;
                IERC20(r).safeTransfer(to, amt);
            }
        }
    }

    function claimRewards(
        address[] calldata,
        uint256 amount,
        address to,
        address reward
    ) external override returns (uint256) {
        uint256 avail = accrued[msg.sender][reward];
        uint256 toClaim = amount > avail ? avail : amount;
        if (toClaim > 0) {
            accrued[msg.sender][reward] = avail - toClaim;
            IERC20(reward).safeTransfer(to, toClaim);
        }
        return toClaim;
    }
}
