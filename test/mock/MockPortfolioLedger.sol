// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IPortfolio} from "contracts/interfaces/IPortfolio.sol";
import {ITradePairs} from "contracts/interfaces/ITradePairs.sol";

/**
 * @title Minimal PortfolioSub ledger for FeeCollector and BuybackVault tests
 * @notice Unlike MockPortfolioSub this one actually holds balances and conserves value, so fuzz tests
 * can assert real invariants such as "the collector is empty after a close" and "nothing was created
 * or destroyed". Reproduces the parts of PortfolioSub the two contracts depend on: the canonical token
 * list, the packed zero terminated getBalances result, the auction transfer restriction, and a bridge
 * fee on withdrawal so tests can never assume the amount sent equals the amount that arrives.
 */
contract MockPortfolioLedger {
    mapping(address => mapping(bytes32 => uint256)) public balances;
    mapping(bytes32 => uint8) public decimalsOf;
    mapping(bytes32 => bool) public listed;
    mapping(bytes32 => ITradePairs.AuctionMode) public auctionModeOf;
    mapping(address => bool) public auctionTransferAllowed;
    bytes32[] private tokenList;

    // basis points of a withdrawal consumed by the bridge, out of 10000
    uint256 public bridgeFeeBps;
    // last withdrawal seen, so tests can assert the burn route without a second chain
    address public lastWithdrawTo;
    bytes32 public lastWithdrawSymbol;
    uint256 public lastWithdrawQuantity;
    uint32 public lastWithdrawChainId;

    error NotListed();
    error AuctionRestricted();
    error InsufficientBalance();
    error SelfTransfer();
    error EmptyList();

    function addToken(bytes32 _symbol, uint8 _decimals) external {
        if (!listed[_symbol]) {
            listed[_symbol] = true;
            tokenList.push(_symbol);
        }
        decimalsOf[_symbol] = _decimals;
    }

    /// @notice Simulates a fee credit, which on the real PortfolioSub emits no event to the recipient
    function credit(address _to, bytes32 _symbol, uint256 _amount) external {
        if (!listed[_symbol]) revert NotListed();
        balances[_to][_symbol] += _amount;
    }

    function setAuctionMode(bytes32 _symbol, ITradePairs.AuctionMode _mode) external {
        auctionModeOf[_symbol] = _mode;
    }

    function setAuctionTransferAllowed(address _who, bool _allowed) external {
        auctionTransferAllowed[_who] = _allowed;
    }

    function setBridgeFeeBps(uint256 _bps) external {
        bridgeFeeBps = _bps;
    }

    function getTokenList() external view returns (bytes32[] memory) {
        return tokenList;
    }

    function getTokenDetails(bytes32 _symbol) external view returns (IPortfolio.TokenDetails memory) {
        return
            IPortfolio.TokenDetails({
                decimals: decimalsOf[_symbol],
                tokenAddress: address(0),
                auctionMode: auctionModeOf[_symbol],
                srcChainId: 1,
                l1Decimals: decimalsOf[_symbol],
                symbol: _symbol,
                symbolId: _symbol,
                sourceChainSymbol: _symbol,
                isVirtual: true,
                yieldStakeBps: 0
            });
    }

    function getBalance(address _owner, bytes32 _symbol) external view returns (uint256, uint256, uint8) {
        uint256 bal = balances[_owner][_symbol];
        return (bal, bal, 1);
    }

    /// @notice Mirrors PortfolioSub: entries with a balance packed from index 0, remainder left zero
    function getBalances(
        address _owner,
        uint256
    ) external view returns (bytes32[] memory symbols, uint256[] memory total, uint256[] memory available) {
        uint256 len = tokenList.length;
        symbols = new bytes32[](len);
        total = new uint256[](len);
        available = new uint256[](len);
        uint256 n;
        for (uint256 i = 0; i < len; ++i) {
            uint256 bal = balances[_owner][tokenList[i]];
            if (bal == 0) continue;
            symbols[n] = tokenList[i];
            total[n] = bal;
            available[n] = bal;
            ++n;
        }
    }

    function transferToken(address _to, bytes32 _symbol, uint256 _quantity) external {
        _move(msg.sender, _to, _symbol, _quantity);
    }

    function bulkTransferTokens(
        address _from,
        address _to,
        bytes32[] calldata _symbols,
        uint256[] calldata _quantities
    ) external {
        if (_symbols.length == 0 || _symbols.length != _quantities.length) revert EmptyList();
        for (uint256 i = 0; i < _symbols.length; ++i) {
            _move(_from, _to, _symbols[i], _quantities[i]);
        }
    }

    /// @notice 7 argument overload used by BuybackVault.burnAlot, applies a bridge fee in transit
    function withdrawToken(
        address _from,
        bytes32 _to,
        bytes32 _symbol,
        uint256 _quantity,
        uint8,
        uint32 _dstChainListOrgChainId,
        bytes1
    ) external {
        if (!listed[_symbol]) revert NotListed();
        if (balances[_from][_symbol] < _quantity) revert InsufficientBalance();
        balances[_from][_symbol] -= _quantity;
        address to = address(uint160(uint256(_to)));
        lastWithdrawTo = to;
        lastWithdrawSymbol = _symbol;
        lastWithdrawQuantity = _quantity;
        lastWithdrawChainId = _dstChainListOrgChainId;
        // the amount that arrives is always net of the bridge fee
        balances[to][_symbol] += _quantity - (_quantity * bridgeFeeBps) / 10000;
    }

    function _move(address _from, address _to, bytes32 _symbol, uint256 _quantity) private {
        if (!listed[_symbol]) revert NotListed();
        if (_from == _to) revert SelfTransfer();
        if (auctionModeOf[_symbol] != ITradePairs.AuctionMode.OFF && !auctionTransferAllowed[msg.sender]) {
            revert AuctionRestricted();
        }
        if (balances[_from][_symbol] < _quantity) revert InsufficientBalance();
        balances[_from][_symbol] -= _quantity;
        balances[_to][_symbol] += _quantity;
    }
}
