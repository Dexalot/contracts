// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title MockQiToken
 * @notice Simulates a BENQI ERC-20 qiToken market (e.g., qiUSDC, qiBTC.b) for testing BenqiAdapter
 */
contract MockQiToken is ERC20 {
    using SafeERC20 for IERC20;

    address public immutable underlying;
    mapping(address => uint256) public underlyingBalances;

    // Optional failure & rounding simulation flags
    uint256 public mockMintErrorCode;
    uint256 public mockRedeemErrorCode;
    uint256 public mockMintRoundingLoss;
    uint256 public mockRedeemRoundingLoss;

    constructor(address _underlying, string memory _name, string memory _symbol) ERC20(_name, _symbol) {
        underlying = _underlying;
    }

    function setMockErrorCodes(uint256 _mintErr, uint256 _redeemErr) external {
        mockMintErrorCode = _mintErr;
        mockRedeemErrorCode = _redeemErr;
    }

    function setMockMintRoundingLoss(uint256 _loss) external {
        mockMintRoundingLoss = _loss;
    }

    function setMockRedeemRoundingLoss(uint256 _loss) external {
        mockRedeemRoundingLoss = _loss;
    }

    function getCash() external view returns (uint256) {
        return IERC20(underlying).balanceOf(address(this));
    }

    function mint(uint256 mintAmount) external returns (uint256) {
        if (mockMintErrorCode != 0) return mockMintErrorCode;

        IERC20(underlying).safeTransferFrom(msg.sender, address(this), mintAmount);
        uint256 credited = mintAmount > mockMintRoundingLoss ? mintAmount - mockMintRoundingLoss : 0;
        underlyingBalances[msg.sender] += credited;
        _mint(msg.sender, credited);
        return 0;
    }

    function redeemUnderlying(uint256 redeemAmount) external returns (uint256) {
        if (mockRedeemErrorCode != 0) return mockRedeemErrorCode;
        require(underlyingBalances[msg.sender] >= redeemAmount, "MockQiToken: insufficient underlying");

        uint256 actualRedeem = redeemAmount > mockRedeemRoundingLoss ? redeemAmount - mockRedeemRoundingLoss : 0;
        // qiTokens burn pro rata, so accrued yield keeps some of them
        uint256 burnAmt = actualRedeem > 0
            ? (balanceOf(msg.sender) * actualRedeem) / underlyingBalances[msg.sender]
            : 0;
        underlyingBalances[msg.sender] -= actualRedeem;
        if (burnAmt > 0) {
            _burn(msg.sender, burnAmt);
        }
        if (actualRedeem > 0) {
            IERC20(underlying).safeTransfer(msg.sender, actualRedeem);
        }
        return 0;
    }

    function balanceOfUnderlying(address owner) external view returns (uint256) {
        return underlyingBalances[owner];
    }

    /**
     * @notice Simulates interest accrual for `account` by pulling `yieldAmount` of underlying
     *         from `msg.sender` into the mock market and crediting `account`'s underlying balance.
     */
    function accrueYield(address account, uint256 yieldAmount) external {
        IERC20(underlying).safeTransferFrom(msg.sender, address(this), yieldAmount);
        underlyingBalances[account] += yieldAmount;
    }
}

/**
 * @title MockQiAvax
 * @notice Simulates BENQI's native AVAX market (qiAVAX) for testing BenqiAdapter
 */
contract MockQiAvax is ERC20 {
    mapping(address => uint256) public underlyingBalances;
    uint256 public mockRedeemErrorCode;
    uint256 public mockMintRoundingLoss;

    constructor() ERC20("BENQI AVAX", "qiAVAX") {}

    receive() external payable {}

    function setMockRedeemErrorCode(uint256 _redeemErr) external {
        mockRedeemErrorCode = _redeemErr;
    }

    function setMockMintRoundingLoss(uint256 _loss) external {
        mockMintRoundingLoss = _loss;
    }

    function getCash() external view returns (uint256) {
        return address(this).balance;
    }

    function mint() external payable {
        uint256 credited = msg.value > mockMintRoundingLoss ? msg.value - mockMintRoundingLoss : 0;
        underlyingBalances[msg.sender] += credited;
        _mint(msg.sender, credited);
    }

    function redeemUnderlying(uint256 redeemAmount) external returns (uint256) {
        if (mockRedeemErrorCode != 0) return mockRedeemErrorCode;
        require(underlyingBalances[msg.sender] >= redeemAmount, "MockQiAvax: insufficient underlying");

        uint256 burnAmt = redeemAmount > 0
            ? (balanceOf(msg.sender) * redeemAmount) / underlyingBalances[msg.sender]
            : 0;
        underlyingBalances[msg.sender] -= redeemAmount;
        if (burnAmt > 0) {
            _burn(msg.sender, burnAmt);
        }

        (bool success, ) = msg.sender.call{value: redeemAmount}("");
        require(success, "MockQiAvax: native transfer failed");
        return 0;
    }

    function balanceOfUnderlying(address owner) external view returns (uint256) {
        return underlyingBalances[owner];
    }

    /**
     * @notice Simulates native AVAX interest accrual for `account` using `msg.value`.
     */
    function accrueYield(address account) external payable {
        underlyingBalances[account] += msg.value;
    }
}

/**
 * @title MockBenqiComptroller
 * @notice Simulates BENQI's Unitroller/Comptroller for testing QI (type 0) and AVAX (type 1) reward claims
 */
contract MockBenqiComptroller {
    address public qiAddress;
    bool public shouldRevert;
    mapping(uint8 => mapping(address => uint256)) public rewardAccrued;

    constructor(address _qiAddress) {
        qiAddress = _qiAddress;
    }

    receive() external payable {}

    function setShouldRevert(bool _shouldRevert) external {
        shouldRevert = _shouldRevert;
    }

    function setRewardAccrued(uint8 rewardType, address holder, uint256 amount) external {
        rewardAccrued[rewardType][holder] = amount;
    }

    function claimReward(uint8 rewardType, address holder, address[] calldata) external {
        claimReward(rewardType, holder);
    }

    function claimReward(uint8 rewardType, address holder) public {
        require(!shouldRevert, "MockBenqiComptroller: claim reverted");
        uint256 amount = rewardAccrued[rewardType][holder];
        if (amount > 0) {
            rewardAccrued[rewardType][holder] = 0;
            if (rewardType == 0) {
                IERC20(qiAddress).transfer(holder, amount);
            } else if (rewardType == 1) {
                (bool ok, ) = holder.call{value: amount}("");
                require(ok, "MockBenqiComptroller: AVAX transfer failed");
            }
        }
    }
}
