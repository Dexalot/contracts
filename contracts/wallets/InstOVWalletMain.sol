// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "@openzeppelin-v5/token/ERC20/IERC20.sol";
import "@openzeppelin-v5/token/ERC20/utils/SafeERC20.sol";

import "../interfaces/IPortfolioMain.sol";
import "../interfaces/IPortfolio.sol";
import "./InstOVWallet.sol";

contract InstOVWalletMain is InstOVWallet {
    using SafeERC20 for IERC20;

    constructor(address _institutionalOwner) InstOVWallet(_institutionalOwner) {}

    modifier onlyInstitutionalOwner() {
        require(msg.sender == institutionalOwner, "IW-DOIO-01");
        _;
    }

    function initialize(address _admin) public initializer {
        require(_admin != address(0), "IW-SAZ-01");

        __AccessControl_init();
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
    }

    function depositToken(
        address,
        bytes32 _symbol,
        uint256 _quantity,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable onlyInstitutionalOwner {
        IPortfolioMain p = IPortfolioMain(portfolio);
        IERC20 token = IERC20(address(p.tokenMap(_symbol)));
        token.safeTransferFrom(msg.sender, address(this), _quantity);
        token.forceApprove(address(p), _quantity);
        p.depositToken{value: msg.value}(address(this), _symbol, _quantity, _bridge);
    }

    function depositNative(
        address payable,
        IPortfolioBridge.BridgeProvider _bridge
    ) external payable onlyInstitutionalOwner {
        IPortfolio(portfolio).depositNative{value: msg.value}(payable(address(this)), _bridge);
    }

    function VERSION() external pure virtual returns (bytes32) {
        return bytes32("1.0.0");
    }
}
