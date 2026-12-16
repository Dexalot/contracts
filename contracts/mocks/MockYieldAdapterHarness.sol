// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import "../yieldAdapters/AvalancheYieldAdapter.sol";

/**
 * @title MockPortfolioMainForYield
 * @notice Minimal PortfolioMain stub returning arbitrary `yieldStakeBps` (e.g. > 10000)
 *         with 0 idle balance to exercise the `toStake == 0` guard in `BaseYieldAdapter.rebalanceYield`.
 */
contract MockPortfolioMainForYield {
    address public yieldAdapter;
    address public tokenAddr;
    uint16 public yieldStakeBps;
    bool public paused;
    bool public nativeDepositsRestricted;

    constructor(address _yieldAdapter, address _tokenAddr, uint16 _yieldStakeBps) {
        yieldAdapter = _yieldAdapter;
        tokenAddr = _tokenAddr;
        yieldStakeBps = _yieldStakeBps;
    }

    function getTokenDetails(bytes32 _symbol) external view returns (IPortfolio.TokenDetails memory details) {
        details.symbol = _symbol;
        details.tokenAddress = tokenAddr;
        details.yieldStakeBps = yieldStakeBps;
    }

    function bridgeFeeCollected(bytes32) external pure returns (uint256) {
        return 0;
    }
}

/**
 * @title MockYieldAdapterHarness
 * @notice Exposes internal BaseYieldAdapter / AvalancheYieldAdapter hooks for branch coverage testing
 */
contract MockYieldAdapterHarness is AvalancheYieldAdapter {
    function callBaseInitUnprotected(address _portfolioMain) external {
        __BaseYieldAdapter_init(_portfolioMain);
    }

    function exposedSupply(address _token, uint256 _amount) external {
        _supply(_token, _amount);
    }

    function exposedWithdraw(address _token, uint256 _amount, address _recipient) external returns (uint256) {
        return _withdraw(_token, _amount, _recipient);
    }

    function exposedBaseIsProtocolShare(address _token) external view returns (bool) {
        return BaseYieldAdapter._isProtocolShare(_token);
    }
}
