// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";

import "../interfaces/IOmniVaultManager.sol";
import "../interfaces/IPortfolioSub.sol";
import "../library/UtilsLibrary.sol";
import "./InstOVWallet.sol";

contract InstOVWalletL1 is InstOVWallet {
    using SafeERC20 for IERC20;

    // Role for interacting on L1
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    // OmniVaultManager, needed for vault interactions
    address public ovManager;

    constructor(address _institutionalOwner) InstOVWallet(_institutionalOwner) {}

    function initialize(address _admin, address _l1Operator) public initializer {
        require(_admin != address(0), "IW-SAZ-01");
        require(_l1Operator != address(0), "IW-SAZ-02");

        __AccessControl_init();
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(OPERATOR_ROLE, _l1Operator);
    }

    function requestDeposit(
        uint256 _vaultId,
        uint16[] calldata _tokens,
        uint256[] calldata _amounts
    ) external onlyRole(OPERATOR_ROLE) returns (bytes32 requestId) {
        return IOmniVaultManager(ovManager).requestDeposit(_vaultId, _tokens, _amounts);
    }

    function requestWithdrawal(
        uint256 _vaultId,
        uint208 _shares
    ) external onlyRole(OPERATOR_ROLE) returns (bytes32 requestId) {
        (, , , , , address shareToken, ) = IOmniVaultManager(ovManager).vaultDetails(_vaultId);
        IERC20(shareToken).forceApprove(ovManager, _shares);
        return IOmniVaultManager(ovManager).requestWithdrawal(_vaultId, _shares);
    }

    function withdrawToken(
        address,
        bytes32,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge,
        uint32 _dstChainListOrgChainId,
        bytes1 _options
    ) external onlyRole(OPERATOR_ROLE) {
        bytes32 toAddress = UtilsLibrary.addressToBytes32(institutionalOwner);
        IPortfolioSub(portfolio).withdrawToken(
            address(this),
            toAddress,
            _symbol,
            _quantity,
            _bridge,
            _dstChainListOrgChainId,
            _options
        );
    }

    function setOVManager(address _ovManager) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_ovManager != address(0), "IW-SAZ-01");
        ovManager = _ovManager;
    }

    function VERSION() external pure virtual returns (bytes32) {
        return bytes32("1.0.0");
    }
}
