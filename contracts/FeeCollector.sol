// SPDX-License-Identifier: BUSL-1.1

pragma solidity 0.8.30;

import "@openzeppelin-upgradeable-v5/access/AccessControlUpgradeable.sol";

import "./interfaces/IPortfolio.sol";
import "./interfaces/IPortfolioSub.sol";
import "./interfaces/ITradePairs.sol";

/**
 * @title Protocol fee collector
 * @notice Set as PortfolioSub.feeAddress. Trading fees are credited here by PortfolioSub.safeTransferFee
 * and DexalotRFQ fees arrive via OmniVaultExecutorSub.collectSwapFees. Neither emits an event to this
 * contract, so epoch accounting works from balance snapshots rather than events.
 * @dev The collector is passive: between closes it only receives, and closeEpoch pushes everything out,
 * which is what makes a snapshot unambiguous. At close the basket is valued in USD and the operating
 * budget is drawn in kind in a configured priority order, stables first, so the operating share never
 * touches the orderbook. Whatever is left goes to the buyback vault.
 * Prices are a standing input maintained separately from the close so closeEpoch stays permissionless.
 * The USD value written at close doubles as an on chain cost basis for a later conversion.
 * There is no generic withdraw. Value leaves only via the two configured destinations.
 * Requires PortfolioSub's AUCTION_TRANSFER_ROLE, otherwise a token entering auction reverts the close
 * with P-AUCT-01.
 */

// The code in this file is part of Dexalot project.
// Please see the LICENSE.txt file for licensing info.
// Copyright 2026 Dexalot.

contract FeeCollector is AccessControlUpgradeable {
    // version
    bytes32 public constant VERSION = bytes32("1.0.2");

    // Epochs run on a fixed grid from `genesis` so a late or missed close never shifts the schedule
    uint256 public constant EPOCH_DURATION = 7 days;
    // How stale prices for an epoch close
    uint256 public constant MAX_PRICE_AGE = 1 hours;
    // Scale for share values. Same convention as Portfolio.TENK and UtilsLibrary.getFee
    uint256 public constant TENK = 100000;

    // Role for the off chain app that maintains prices
    bytes32 public constant PRICE_FEEDER_ROLE = keccak256("PRICE_FEEDER_ROLE");

    // Ceiling on the per epoch operating budget, in bytecode so no admin key can raise it. Capping the
    // budget rather than opex's share of the basket is deliberate: in a lean epoch the operating draw
    // should take the whole basket. What this guarantees is that the buyback vault receives
    // max(0, basketValue - MAX_WEEKLY_OPEX_BUDGET), so its share rises as revenue grows past the cap.
    uint256 public constant MAX_WEEKLY_OPEX_BUDGET = 1_000_000e18; // $1m per epoch

    IPortfolioSub public portfolio;
    // Receives the operating draw, in kind. Exits the system.
    address public treasury;
    // Receives everything else. Converts to ALOT for burn / rewards.
    address public buybackVault;

    // Timestamp epoch 0 starts at
    uint256 public genesis;
    // Index of the next epoch awaiting settlement. All epochs below this one are settled.
    uint256 public nextEpochToClose;

    // USD per whole token, scaled by 1e18. 1e18 is $1.
    mapping(bytes32 => uint256) public prices;
    // When setPrices last ran. One timestamp for the whole set rather than one per symbol
    uint256 public pricesUpdatedAt;
    // Symbols drawn from first when funding the budget, in order. Typically stables then majors.
    bytes32[] public opexOrder;
    // Operating budget per epoch in USD, scaled by 1e18
    uint256 public weeklyOpexBudget;

    /**
     * @notice  Emitted once per closeEpoch call. The summary line for an epoch.
     * @param   fromEpoch  First epoch settled by this call
     * @param   toEpoch  Last epoch settled by this call. Greater than fromEpoch when closes were missed.
     * @param   basketValue  Total USD value of everything settled, 1e18 scale
     * @param   opexFunded  USD value drawn to the treasury
     * @param   shortfall  Budget the basket could not cover. Non zero means a lean epoch.
     */
    event EpochClosed(
        uint256 indexed fromEpoch,
        uint256 indexed toEpoch,
        uint256 basketValue,
        uint256 opexFunded,
        uint256 shortfall
    );

    /**
     * @notice  Emitted once per token per close. The complete accrual record for that token.
     * @dev     One event rather than a separate valuation and one leg per destination, so an indexer
     * gets accrual, cost basis and distribution from a single row. `price` is the on chain cost basis:
     * comparing it against the execution price of a later conversion gives realised P&L from events
     * alone. toTreasury + toBuyback always equals quantity.
     * @param   epoch  Epoch being settled
     * @param   symbol  Symbol settled
     * @param   quantity  Amount held at close
     * @param   price  USD per whole token, 1e18 scale, used for this close
     * @param   toTreasury  Amount sent to the treasury in kind
     * @param   toBuyback  Amount sent to the buyback vault
     */
    event TokenSettled(
        uint256 indexed epoch,
        bytes32 indexed symbol,
        uint256 quantity,
        uint256 price,
        uint256 toTreasury,
        uint256 toBuyback
    );

    event PriceUpdated(bytes32 indexed symbol, uint256 price);
    event OpexBudgetUpdated(uint256 oldBudget, uint256 newBudget);
    event OpexOrderUpdated(bytes32[] order);
    event AddressSet(string indexed name, string actionName, address oldAddress, address newAddress);

    /**
     * @notice  Initializer
     * @param   _portfolio  PortfolioSub address
     * @param   _treasury  Address receiving the operating draw in kind
     * @param   _buybackVault  Address receiving everything else
     * @param   _weeklyOpexBudget  Operating budget per epoch in USD, 1e18 scale
     * @param   _genesis  Timestamp epoch 0 starts at. At most EPOCH_DURATION in the past, never future.
     */
    function initialize(
        address _portfolio,
        address _treasury,
        address _buybackVault,
        uint256 _weeklyOpexBudget,
        uint256 _genesis,
        address _admin
    ) external initializer {
        require(_portfolio != address(0) && _treasury != address(0) && _buybackVault != address(0), "FC-ZADDR-01");
        // Backdating aligns the epoch grid to a chosen weekday and hour instead of whenever the deploy
        // transaction lands. It is capped at one epoch so no epoch is already owed at deployment, and
        // it cannot be set in the future because currentEpoch would then underflow until that time.
        require(_genesis <= block.timestamp && block.timestamp - _genesis < EPOCH_DURATION, "FC-IVGN-01");
        __AccessControl_init();
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(PRICE_FEEDER_ROLE, _admin);
        portfolio = IPortfolioSub(_portfolio);
        treasury = _treasury;
        buybackVault = _buybackVault;
        genesis = _genesis;
        _setWeeklyOpexBudget(_weeklyOpexBudget);
    }

    /**
     * @notice  Required. PortfolioSub can push native ALOT to any holder of an ALOT balance via autoGas,
     * and PortfolioBridgeMain refunds the fee payer with a zero value call during withdrawals. Without a
     * payable receiver both paths revert.
     */
    receive() external payable {}

    /**
     * @notice  Epoch index for the current timestamp
     * @return  uint256  Epoch index
     */
    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - genesis) / EPOCH_DURATION;
    }

    /**
     * @notice  Settles every fully elapsed epoch and empties the collector
     * @dev     Permissionless and argument free so it cannot depend on keeper liveness and can only
     * move value along the configured destinations. Missed closes cannot be split back into individual
     * epochs, so one call settles the whole outstanding range and EpochClosed records it.
     */
    function closeEpoch() external {
        uint256 epoch = currentEpoch();
        uint256 fromEpoch = nextEpochToClose;
        // The current epoch is still accruing, only settle epochs that have fully elapsed
        require(epoch > fromEpoch, "FC-EPNC-01");
        require(block.timestamp - pricesUpdatedAt <= MAX_PRICE_AGE, "FC-STPR-01");
        uint256 toEpoch = epoch - 1;
        nextEpochToClose = epoch;

        (bytes32[] memory symbols, uint256[] memory balances, uint256 count) = _snapshot();
        (uint256 basketValue, uint256 funded, uint256 shortfall) = _allocate(
            symbols,
            balances,
            count,
            toEpoch,
            toEpoch - fromEpoch + 1
        );
        emit EpochClosed(fromEpoch, toEpoch, basketValue, funded, shortfall);
    }

    /**
     * @notice  Sets USD prices for a batch of symbols
     * @dev     Maintained on its own cadence by the off chain price app, like gasSwapRatio. Keeping it
     * separate from closeEpoch is what lets the close stay permissionless.
     * @param   _symbols  Symbols to price
     * @param   _prices  USD per whole token, 1e18 scale
     */
    function setPrices(bytes32[] calldata _symbols, uint256[] calldata _prices) external onlyRole(PRICE_FEEDER_ROLE) {
        uint256 len = _symbols.length;
        require(len == _prices.length && len > 0, "FC-ARLM-01");
        for (uint256 i = 0; i < len; ++i) {
            prices[_symbols[i]] = _prices[i];
            emit PriceUpdated(_symbols[i], _prices[i]);
        }
        pricesUpdatedAt = block.timestamp;
    }

    /**
     * @notice  Sets the per epoch operating budget
     * @param   _weeklyOpexBudget  Budget in USD, 1e18 scale. At most MAX_WEEKLY_OPEX_BUDGET.
     */
    function setWeeklyOpexBudget(uint256 _weeklyOpexBudget) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setWeeklyOpexBudget(_weeklyOpexBudget);
    }

    /**
     * @notice  Sets the order symbols are drawn in when funding the budget
     * @dev     Symbols not listed are still drawn from afterwards, in token list order. That only
     * happens when the listed ones fell short, where taking illiquid tokens beats underfunding opex.
     * @param   _order  Symbols in draw order, typically stables then majors
     */
    function setOpexOrder(bytes32[] calldata _order) external onlyRole(DEFAULT_ADMIN_ROLE) {
        delete opexOrder;
        for (uint256 i = 0; i < _order.length; ++i) {
            opexOrder.push(_order[i]);
        }
        emit OpexOrderUpdated(_order);
    }

    /**
     * @notice  Sets the treasury address
     * @param   _treasury  New treasury address
     */
    function setTreasury(address _treasury) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_treasury != address(0), "FC-ZADDR-01");
        emit AddressSet("FEECOLLECTOR", "SET_TREASURY", treasury, _treasury);
        treasury = _treasury;
    }

    /**
     * @notice  Sets the PortfolioSub address
     * @dev     Every transfer this contract makes goes through it, so a wrong value silently redirects
     * an entire epoch's fees.
     * @param   _portfolio  New PortfolioSub address
     */
    function setPortfolio(address _portfolio) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_portfolio != address(0), "FC-ZADDR-01");
        emit AddressSet("FEECOLLECTOR", "SET_PORTFOLIO", address(portfolio), _portfolio);
        portfolio = IPortfolioSub(_portfolio);
    }

    /**
     * @notice  Sets the buyback vault address
     * @param   _buybackVault  New buyback vault address
     */
    function setBuybackVault(address _buybackVault) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_buybackVault != address(0), "FC-ZADDR-01");
        emit AddressSet("FEECOLLECTOR", "SET_BUYBACKVAULT", buybackVault, _buybackVault);
        buybackVault = _buybackVault;
    }

    /**
     * @return  bytes32[]  Current opex draw order
     */
    function getOpexOrder() external view returns (bytes32[] memory) {
        return opexOrder;
    }

    function _setWeeklyOpexBudget(uint256 _weeklyOpexBudget) private {
        require(_weeklyOpexBudget <= MAX_WEEKLY_OPEX_BUDGET, "FC-BGMX-01");
        emit OpexBudgetUpdated(weeklyOpexBudget, _weeklyOpexBudget);
        weeklyOpexBudget = _weeklyOpexBudget;
    }

    /**
     * @notice  Snapshots every distributable balance held by this contract
     * @dev     Uses PortfolioSub's canonical token list rather than a local one, so a newly listed pair
     * cannot silently strand fees that no generic withdraw could recover.
     * @return  symbols  Symbols carrying a balance, packed into the first `count` entries
     * @return  balances  Corresponding available balances
     * @return  count  Number of populated entries
     */
    function _snapshot() private view returns (bytes32[] memory symbols, uint256[] memory balances, uint256 count) {
        uint256[] memory total;
        (symbols, total, balances) = portfolio.getBalances(address(this), 0);
        uint256 len = symbols.length;
        while (count < len && symbols[count] != bytes32(0)) {
            ++count;
        }
    }

    /**
     * @notice  Values the basket, funds the budget in kind by priority, sends the rest to the vault
     * @dev     Three phases, kept as separate frames to stay inside the stack limit: value the basket,
     * work out what the budget claims without moving anything, then settle. Every entry is fully
     * emptied, so the collector holds nothing after a close.
     * @return  basketValue  Total USD value of the snapshot
     * @return  funded  USD value drawn to the treasury
     * @return  shortfall  Budget the basket could not cover
     */
    function _allocate(
        bytes32[] memory _symbols,
        uint256[] memory _balances,
        uint256 _count,
        uint256 _epoch,
        uint256 _epochsCovered
    ) private returns (uint256 basketValue, uint256 funded, uint256 shortfall) {
        uint256[] memory values = new uint256[](_count);
        // quantity of each entry the operating budget claims
        uint256[] memory taken = new uint256[](_count);

        for (uint256 i = 0; i < _count; ++i) {
            values[i] = _toUsd(_symbols[i], _balances[i]);
            basketValue += values[i];
        }

        uint256 budget = weeklyOpexBudget * _epochsCovered;
        funded = _draw(_symbols, _balances, values, taken, _count, budget);
        shortfall = budget - funded;
        _settle(_symbols, _balances, taken, _count, _epoch);
    }

    /**
     * @notice  Claims the operating budget across the snapshot, configured symbols first
     * @dev     Bookkeeping only, writes into `_taken` and `_values`. No clamp: if the basket cannot
     * cover the budget the draw runs out of tokens, opex takes everything and the caller records the
     * shortfall, so in a lean epoch the buyback gets nothing. Symbols outside opexOrder are drawn from
     * afterwards, in token list order, which only happens when the listed ones fell short.
     * @param   _budget  Budget to fund, one weeklyOpexBudget per epoch this close covers
     * @return  drawn  USD actually claimed for the treasury
     */
    function _draw(
        bytes32[] memory _symbols,
        uint256[] memory _balances,
        uint256[] memory _values,
        uint256[] memory _taken,
        uint256 _count,
        uint256 _budget
    ) private view returns (uint256 drawn) {
        uint256 remaining = _budget;
        uint256 claimed;
        uint256 orderLen = opexOrder.length;
        for (uint256 j = 0; j < orderLen && remaining > 0; ++j) {
            bytes32 wanted = opexOrder[j];
            for (uint256 i = 0; i < _count; ++i) {
                if (_symbols[i] == wanted) {
                    (remaining, claimed) = _take(_symbols, _balances, _values, _taken, i, remaining);
                    drawn += claimed;
                    break;
                }
            }
        }
        for (uint256 i = 0; i < _count && remaining > 0; ++i) {
            (remaining, claimed) = _take(_symbols, _balances, _values, _taken, i, remaining);
            drawn += claimed;
        }
    }

    /**
     * @notice  Claims up to `_remaining` USD of value from entry `_i` for the operating budget
     * @dev     Records the quantity in `_taken` and writes down `_values` so a later pass skips an
     * entry that is already drained.
     * @return  remaining  Budget still unfunded after this claim
     * @return  drawn  USD actually claimed, under what was asked for when the quantity floors down
     */
    function _take(
        bytes32[] memory _symbols,
        uint256[] memory _balances,
        uint256[] memory _values,
        uint256[] memory _taken,
        uint256 _i,
        uint256 _remaining
    ) private view returns (uint256 remaining, uint256 drawn) {
        uint256 value = _values[_i];
        if (value == 0) {
            return (_remaining, 0);
        }
        if (value <= _remaining) {
            // whole balance is needed, claim it all and avoid a round trip through the price
            _taken[_i] = _balances[_i];
            _values[_i] = 0;
            return (_remaining - value, value);
        }
        (uint256 quantity, uint256 takenValue) = _claim(_symbols[_i], _remaining, _balances[_i]);
        // one atomic unit is worth more than what is left, pass the budget to a finer grained token
        if (quantity == 0) {
            return (_remaining, 0);
        }
        _taken[_i] = quantity;
        // write down what was claimed, not what was asked for, or EpochClosed overstates the funding
        _values[_i] = value - takenValue;
        return (0, takenValue);
    }

    /**
     * @notice  Moves every entry out and records it, one event per token
     * @dev     Leaves the collector empty by construction: each entry sends `_taken` to the treasury
     * and its entire remainder to the buyback vault, so the two legs always sum to the balance. \
     * Settled as two bulk transfers rather than up to 2N individual ones. Besides the obvious saving
     * on external calls, PortfolioSub runs autoGas once per bulkTransferTokens rather than once per
     * transfer, so a close triggers two gas top ups instead of one per token.
     */
    function _settle(
        bytes32[] memory _symbols,
        uint256[] memory _balances,
        uint256[] memory _taken,
        uint256 _count,
        uint256 _epoch
    ) private {
        uint256[] memory remainder = new uint256[](_count);
        for (uint256 i = 0; i < _count; ++i) {
            remainder[i] = _balances[i] - _taken[i];
            emit TokenSettled(_epoch, _symbols[i], _balances[i], prices[_symbols[i]], _taken[i], remainder[i]);
        }
        _send(_symbols, _taken, _count, treasury);
        _send(_symbols, remainder, _count, buybackVault);
    }

    /**
     * @notice  Sends the non zero entries of `_quantities` to `_to` in a single bulk transfer
     * @dev     bulkTransferTokens walks the entire array and requires every symbol to be listed, so a
     * zero padded tail is not skipped, it reverts the close with P-ETNS-01. The arrays must therefore
     * be exactly as long as the number of non zero legs.
     * The leg count is only known after walking `_quantities`, so the alternatives are a counting pass
     * before allocating, or having the caller count and pass the total down. Both measured ~2.9k more
     * gas per close than shrinking in place.
     * Shrinking in place is safe because `n <= _count` always holds: both arrays are allocated at
     * `_count` and `n` is incremented at most once per iteration, so this only ever shrinks. Solidity
     * never reclaims memory, the free memory pointer is untouched, every element below `n` is written
     * by the loop and nothing reads past it.
     * @param   _symbols  Symbols, aligned with _quantities
     * @param   _quantities  Amounts to send, zeros are skipped
     * @param   _count  Number of populated entries in the source arrays
     * @param   _to  Destination
     */
    function _send(bytes32[] memory _symbols, uint256[] memory _quantities, uint256 _count, address _to) private {
        bytes32[] memory symbols = new bytes32[](_count);
        uint256[] memory quantities = new uint256[](_count);
        uint256 n;
        for (uint256 i = 0; i < _count; ++i) {
            if (_quantities[i] == 0) {
                continue;
            }
            symbols[n] = _symbols[i];
            quantities[n] = _quantities[i];
            ++n;
        }
        // nothing to send: bulkTransferTokens rejects a zero length list with P-ARLM-01
        if (n == 0) {
            return;
        }
        // shrink both arrays from _count to n. See the invariant argument above.
        // solhint-disable-next-line no-inline-assembly
        assembly {
            mstore(symbols, n)
            mstore(quantities, n)
        }
        portfolio.bulkTransferTokens(address(this), _to, symbols, quantities);
    }

    /**
     * @notice  Values a quantity of a symbol in USD
     * @param   _symbol  Symbol to value
     * @param   _quantity  Amount in the token's own decimals
     * @return  uint256  Value in USD, 1e18 scale. Zero when no price is set, which routes the whole
     * balance to the buyback vault rather than letting an unpriced token fund operations.
     */
    function _toUsd(bytes32 _symbol, uint256 _quantity) private view returns (uint256) {
        uint256 price = prices[_symbol];
        if (price == 0) {
            return 0;
        }
        return (_quantity * price) / (10 ** IPortfolio(address(portfolio)).getTokenDetails(_symbol).decimals);
    }

    /**
     * @notice  What `_value` of USD buys of a symbol, and what that quantity is actually worth
     * @dev     The two differ because the quantity floors to whole atomic units. Returned together so
     * the decimals lookup, an external call, happens once. `_cap` clamps the quantity before valuing it.
     * @param   _symbol  Symbol to convert into
     * @param   _value  Value in USD, 1e18 scale
     * @param   _cap  Most that can be claimed, in the token's own decimals
     * @return  quantity  Amount claimed, in the token's own decimals
     * @return  claimedValue  Value in USD of that quantity, 1e18 scale. At most `_value`.
     */
    function _claim(
        bytes32 _symbol,
        uint256 _value,
        uint256 _cap
    ) private view returns (uint256 quantity, uint256 claimedValue) {
        uint256 price = prices[_symbol];
        if (price == 0) {
            return (0, 0);
        }
        uint256 unit = 10 ** IPortfolio(address(portfolio)).getTokenDetails(_symbol).decimals;
        quantity = (_value * unit) / price;
        if (quantity > _cap) {
            quantity = _cap;
        }
        claimedValue = (quantity * price) / unit;
    }
}
