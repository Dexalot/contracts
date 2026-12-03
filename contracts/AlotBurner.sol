// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.30;

/**
 * @title Terminal sink for the ALOT buyback
 * @notice Burns every ALOT it holds. Deployed on the mainnet rather than the Dexalot L1 because L1 ALOT
 * is a bridged representation of ALOT locked in PortfolioMain, so burning the L1 entry would orphan the
 * locked tokens without reducing ERC20 supply.
 * @dev No withdrawal function of any kind, no roles, no owner, no initializer and no proxy. The bytecode
 * is the guarantee that tokens sent here can only be destroyed.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2026 Dexalot.

interface IERC20Burnable {
    function burn(uint256 amount) external;

    function balanceOf(address account) external view returns (uint256);

    function totalSupply() external view returns (uint256);
}

contract AlotBurner {
    bytes32 public constant VERSION = bytes32("1.0.0");

    IERC20Burnable public immutable alot;

    uint256 public totalBurned; // cumulative amount destroyed by this contract

    event Burned(uint256 amount, uint256 newTotalSupply, uint256 cumulativeBurned);

    /**
     * @param   _alot  Address of the ALOT token
     */
    constructor(address _alot) {
        require(_alot != address(0), "AB-ZADDR-01");
        alot = IERC20Burnable(_alot);
    }

    /**
     * @notice  Destroys the entire ALOT balance held by this contract
     * @dev     Permissionless as there is nothing to decide and nothing to steal. Reads its own balance
     * instead of taking an amount because bridge fees are deducted in transit, so the amount arriving is
     * never the amount BuybackVault sent.
     */
    function burn() external {
        uint256 balance = alot.balanceOf(address(this));
        require(balance > 0, "AB-ZBAL-01");
        totalBurned += balance;
        alot.burn(balance);
        emit Burned(balance, alot.totalSupply(), totalBurned);
    }
}
