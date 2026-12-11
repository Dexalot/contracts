import Utils from './utils';

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import {
    DexalotToken,
    OrderBooks,
    PortfolioBridgeMain,
    PortfolioMain,
    PortfolioSub,
    TradePairs,
    MockToken,
    BannedAccounts,
    PortfolioMinterMock,
    GasStation,
    ExchangeSub,
    DelayedTransfers,
    PortfolioSubHelper,
    TradePairs__factory,
    PortfolioMinterMock__factory,
    GasStation__factory,
    ExchangeSub__factory,
    ExchangeMain,
    ExchangeMain__factory,
    Staking,
    Staking__factory,
    TokenVestingCloneFactory,
    PortfolioBridgeSub,
    PortfolioMinter,
    MainnetRFQ,
    NativeMinterMock,
    InventoryManager,
    MockWrappedToken,
    AlotOFT,
    AlotOFTAdapter,
    AlotOFTAdapter__factory,
    LzV2App,
    DexalotTokenOFT,
    DexalotTokenOFTMinter,
    SolPortfolioBridgeMock,
    DexalotRouter,
    OmniVaultManager,
    OmniVaultCreator,
    OmniVaultShare,
    OmniVaultExecutor,
    OmniVaultExecutorSub,
    DexalotRFQ,
    FeeCollector,
    BuybackVault,
    AlotBurner,
    AaveYieldAdapter,
    AvalancheYieldAdapter,
    MockQiToken,
    MockQiAvax,
    MockAaveV3Pool,
    MockPoolAddressesProvider,
    MockAaveV4Hub,
    MockAaveV4Spoke
} from '../typechain-types'
import { Options } from '@layerzerolabs/lz-v2-utilities'
// import { NativeMinterMock } from "../typechain-types/contracts/mocks";

// import { LZEndpointMock__factory, NativeMinterMock__factory } from "../typechain-types/factories/contracts/mocks";

import { ethers, upgrades, deployments, artifacts} from "hardhat";
import { BigNumber, Contract, ContractFactory, Wallet } from 'ethers';
upgrades.silenceWarnings();

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
// Fuji details. Gunzilla chainListOrgId is madeup
const cChain = { native: "AVAX", nativeBytes32: Utils.fromUtf8("AVAX"), evm_decimals:18, lzChainId: 10106, chainListOrgId: 43113, wrappedNative :"WAVAX" , wNativeBytes32: Utils.fromUtf8("WAVAX")};
const arbitrumChain = { native: "ETH", nativeBytes32: Utils.fromUtf8("ETH"), evm_decimals:18, lzChainId: 10231, chainListOrgId: 421614 , wrappedNative :"WETH" , wNativeBytes32: Utils.fromUtf8("WETH")};
const gunzillaSubnet = { native: "GUN", nativeBytes32: Utils.fromUtf8("GUN"), evm_decimals: 18, lzChainId: 10236, chainListOrgId: 49321 , wrappedNative :"WGUN" , wNativeBytes32: Utils.fromUtf8("WGUN")};
// Adding the native token for base as ETHB otherwise it clashes with arbitrumChain.
const baseChain = { native: "ETHB", nativeBytes32: Utils.fromUtf8("ETHB"), evm_decimals: 18, lzChainId: 10245, chainListOrgId: 84532, wrappedNative :"WETHB" , wNativeBytes32: Utils.fromUtf8("WETHB") };
const bnbChain = { native: "BNB", nativeBytes32: Utils.fromUtf8("BNB"), evm_decimals: 18, lzChainId: 10102, chainListOrgId: 97, wrappedNative :"WBNB" , wNativeBytes32: Utils.fromUtf8("WBNB") };
const solChain = { native: "SOL", nativeBytes32: Utils.fromUtf8("SOL"), evm_decimals: 9, lzChainId: 10168, chainListOrgId: 5459788, wrappedNative :"WSOL" , wNativeBytes32: Utils.fromUtf8("WSOL") };
const dexalotSubnet = { native: "ALOT", nativeBytes32: Utils.fromUtf8("ALOT"), evm_decimals: 18, lzChainId: 10118, chainListOrgId: 432201 , wrappedNative :"WALOT" , wNativeBytes32: Utils.fromUtf8("WALOT")};
const chainsArray = [cChain, arbitrumChain , baseChain, gunzillaSubnet, dexalotSubnet] //

const lzBridge = 0;

const maxGas = { PortfolioMain: 400000, PortfolioSub: 400000, MainnetRFQ: 150000 };

const isCoverage = Boolean((process.env as any).SOLIDITY_COVERAGE || (global as any).__SOLIDITY_COVERAGE_RUNNING);

interface Signers {
    owner: SignerWithAddress,
    admin: SignerWithAddress,
    auctionAdmin: SignerWithAddress,
    trader1: SignerWithAddress,
    trader2: SignerWithAddress,
    treasurySafe: SignerWithAddress,
    feeSafe: SignerWithAddress,
    other1: SignerWithAddress,
    other2: SignerWithAddress
}

interface PortfolioAvaxContracts {
    portfolioMain: PortfolioMain,
    wrappedNative?: MockWrappedToken,
    portfolioSub: PortfolioSub,
    gasStation: GasStation,
    portfolioMinter: PortfolioMinterMock,
    delayedTransfers: DelayedTransfers,
    inventoryManager: InventoryManager,
    portfolioSubHelper: PortfolioSubHelper,
    portfolioBridgeMainnet: PortfolioBridgeMain,
    portfolioBridgeSub: PortfolioBridgeSub,
    lzEndpointMainnet: Contract,
    lzEndpointSub: Contract,
    lzAppMainnet: LzV2App,
    lzAppSub: LzV2App,
    mainnetRFQ: MainnetRFQ,
    dexalotRouter: DexalotRouter,
    alot: MockToken,
    feeCollector: FeeCollector,
    buybackVault: BuybackVault,
    alotBurner: AlotBurner,
    avalancheYieldAdapter: AvalancheYieldAdapter,
    mockQiAvax: MockQiAvax,
    mockAaveV3Pool: MockAaveV3Pool,
    mockAaveV3Provider: MockPoolAddressesProvider,
    mockAaveV4Hub: MockAaveV4Hub,
    mockAaveV4Spoke: MockAaveV4Spoke
}

interface FeeTreasuryContracts {
    feeCollector: FeeCollector,
    buybackVault: BuybackVault,
    alotBurner: AlotBurner
}

interface MultiPortfolioContracts {
    portfolioAvax: PortfolioAvaxContracts,
    portfolioArb:  PortfolioMainBundle,
    portfolioGun:  PortfolioMainBundle,
    portfolioBase: PortfolioMainBundle,
    portfolioSub: PortfolioSub,
    gasStation: GasStation,
    inventoryManager: InventoryManager,
    portfolioMinter: PortfolioMinterMock,
    portfolioBridgeAvax: PortfolioBridgeMain,
    portfolioBridgeArb: PortfolioBridgeMain,
    portfolioBridgeGun: PortfolioBridgeMain,
    portfolioBridgeBase: PortfolioBridgeMain,
    portfolioBridgeSub: PortfolioBridgeSub,
    portfolioSubHelper: PortfolioSubHelper,
    lzEndpointAvax: Contract,
    lzEndpointArb: Contract,
    lzEndpointBase: Contract,
    lzEndpointGun: Contract,
    lzEndpointSub: Contract,
    lzAppAvax: LzV2App,
    lzAppArb: LzV2App,
    lzAppBase: LzV2App,
    lzAppGun: LzV2App,
    lzAppSub: LzV2App,
    mainnetRFQAvax: MainnetRFQ,
    mainnetRFQArb: MainnetRFQ,
    mainnetRFQBase: MainnetRFQ,
    mainnetRFQGun: MainnetRFQ,
    alot: MockToken | undefined
}

interface VaultContracts {
    omniVaultRegistry: OmniVaultCreator,
    omniVaultCreator: OmniVaultCreator,
    omniVaultShare: OmniVaultShare,
    omniVaultExecutor: OmniVaultExecutor,
    omniVaultExecutorMain: OmniVaultExecutor,
    omniVault: OmniVaultManager,
    dexalotRFQ: DexalotRFQ
}

export interface AaveUnifiedYieldContracts {
    aaveYieldAdapter: AaveYieldAdapter,
    mockAavePool?: MockAaveV3Pool,
    addressesProvider?: MockPoolAddressesProvider,
    mockAaveV4Hub?: MockAaveV4Hub,
    mockAaveV4Spoke?: MockAaveV4Spoke,
    weth: MockWrappedToken,
}

interface PortfolioMainBundle {
    portfolioMain: PortfolioMain,
    wrappedNative?: MockWrappedToken,
    aaveYieldAdapter?: AaveYieldAdapter,
    mockAavePool?: MockAaveV3Pool,
    mockAaveV4Hub?: MockAaveV4Hub,
    mockAaveV4Spoke?: MockAaveV4Spoke
}


/*
    Dexalot global test deployments
    Please load this fixtures when necessary
    You should call fixtures in the same order as the test suite
*/

export const getChains = () => {
    return { cChain, dexalotSubnet, arbitrumChain, gunzillaSubnet , baseChain, solChain, chainsArray };
}

export const getBnBChain = () => {
    const bnbchainsArray = [cChain, bnbChain];
    return { bnbChain, dexalotSubnet,  bnbchainsArray };
}

export const getAccounts = async (): Promise<Signers> => {
    const [owner, admin, auctionAdmin, trader1, trader2, treasurySafe, feeSafe, other1, other2] = await ethers.getSigners();
    return { owner, admin, auctionAdmin, trader1, trader2, treasurySafe, feeSafe, other1, other2 };
}

export const deployDexalotToken = async (): Promise<DexalotToken> => {
    const DexalotToken = await ethers.getContractFactory("DexalotToken");
    const token: DexalotToken = await DexalotToken.deploy() as DexalotToken;
    return token;
}

export const deployMockToken = async (tokenStr: string, tokenDecimals: number): Promise<MockToken> => {
    const MockToken = await ethers.getContractFactory("MockToken");
    const mockToken: MockToken = await MockToken.deploy("Mock " + tokenStr + " Token", tokenStr, tokenDecimals) as MockToken;
    return mockToken;
}

export const deployMockWrappedToken = async (tokenStr: string, tokenDecimals: number): Promise<MockWrappedToken> => {
    const MockToken = await ethers.getContractFactory("MockWrappedToken");
    const mockToken: MockWrappedToken = await MockToken.deploy("Mock Wrapped " + tokenStr + " Token", tokenStr, tokenDecimals) as MockWrappedToken;
    return mockToken;
}

export const deployBannedAccounts = async (): Promise<BannedAccounts> => {
    const { admin } = await getAccounts();
    const BannedAccounts = await ethers.getContractFactory("BannedAccounts");
    const bannedAccounts: BannedAccounts = await upgrades.deployProxy(BannedAccounts, [admin.address]) as BannedAccounts;

    return bannedAccounts;
}

export const deployLZEndpoint = async (sourceChainID: number): Promise<Contract> => {
    const { owner } = await getAccounts();

    const EndpointV2MockArtifact = await deployments.getArtifact('EndpointV2Mock');
    const EndpointV2Mock = new ContractFactory(
      EndpointV2MockArtifact.abi,
      EndpointV2MockArtifact.bytecode,
      owner,
    );
    const lzEndpointMock = await EndpointV2Mock.deploy(
        sourceChainID
    );
    return lzEndpointMock;
}

export const deployOrderBooks = async (): Promise<OrderBooks> => {
    const OrderBooks = await ethers.getContractFactory("OrderBooks") ;
    const orderBook: OrderBooks = await upgrades.deployProxy(OrderBooks) as OrderBooks
    return orderBook;
}

export const deployDelayedTransfers = async (portfolioBridgeSub: PortfolioBridgeSub): Promise<DelayedTransfers> => {
    const DelayedTransfers = await ethers.getContractFactory("DelayedTransfers") ;
    const delayedTransfers: DelayedTransfers = await upgrades.deployProxy(DelayedTransfers,[portfolioBridgeSub.address]) as DelayedTransfers
    return delayedTransfers;
}

export const deployPortfolioSubHelper = async (): Promise<PortfolioSubHelper> => {
    const PortfolioSubHelper = await ethers.getContractFactory("PortfolioSubHelper") ;
    const portfolioSubHelper: PortfolioSubHelper = await upgrades.deployProxy(PortfolioSubHelper) as PortfolioSubHelper
    return portfolioSubHelper;
}

export const deployPortfolioMain = async (chainDetails: any, addWrappedNative = false): Promise<PortfolioMainBundle> => {
    debugLog(`[Deploy] PortfolioMain (${chainDetails.native}, chainId=${chainDetails.chainListOrgId}, addWrappedNative=${addWrappedNative})...`);
    const PortfolioMain = await ethers.getContractFactory("PortfolioMain");
    const portfolioMain: PortfolioMain = await upgrades.deployProxy(PortfolioMain, [chainDetails.nativeBytes32, chainDetails.chainListOrgId]) as PortfolioMain;
    const bannedAccounts: BannedAccounts = await deployBannedAccounts();
    await portfolioMain.setBannedAccounts(bannedAccounts.address);
    debugLog(`[Deploy]   PortfolioMain deployed @ ${portfolioMain.address} | BannedAccounts @ ${bannedAccounts.address}`);

    let wrappedNative: MockWrappedToken | undefined;
    if (addWrappedNative) {
        wrappedNative = await deployMockWrappedToken(chainDetails.wrappedNative, chainDetails.evm_decimals);
        // WrappedNative needs to be added to PortfolioMain with the proper address which will also set its gasSwapRatio to 0.1
        await portfolioMain.addToken(chainDetails.wNativeBytes32, wrappedNative.address, chainDetails.evm_decimals, chainDetails.evm_decimals, '0', ethers.utils.parseUnits('0.1', chainDetails.evm_decimals));
        await portfolioMain.setWrappedNative(chainDetails.wNativeBytes32);
        debugLog(`[Deploy]   WrappedNative (${chainDetails.wrappedNative}) deployed & registered @ ${wrappedNative.address}`);
    }

    return { portfolioMain, wrappedNative };
}

export const deployPortfolioSub = async (native: string): Promise<PortfolioSub> => {
    debugLog(`[Deploy] PortfolioSub (${native}, chainId=${dexalotSubnet.chainListOrgId})...`);
    const {feeSafe, treasurySafe } = await getAccounts();

    const PortfolioSub = await ethers.getContractFactory("PortfolioSub") ;
    const portfolioSub: PortfolioSub = await upgrades.deployProxy(PortfolioSub, [Utils.fromUtf8(native), dexalotSubnet.chainListOrgId]) as PortfolioSub;
    await portfolioSub.setFeeAddress(feeSafe.address);
    await portfolioSub.setTreasury(treasurySafe.address);
    debugLog(`[Deploy]   PortfolioSub deployed @ ${portfolioSub.address}`);
    return portfolioSub;
}

export const deployMainnetRFQ = async (signer: SignerWithAddress, portfolioBridgeMain: PortfolioBridgeMain): Promise<MainnetRFQ> => {
    const MainnetRFQ = await ethers.getContractFactory("MainnetRFQ") ;
    const mainnetRFQ: MainnetRFQ = await upgrades.deployProxy(MainnetRFQ, [signer.address]) as MainnetRFQ;
    await mainnetRFQ.setPortfolioBridge(portfolioBridgeMain.address);
    await mainnetRFQ.setPortfolioMain();
    await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), mainnetRFQ.address);
    return mainnetRFQ;
}

export const deployDexalotRouter = async (owner: SignerWithAddress, mainnetRFQ: MainnetRFQ): Promise<DexalotRouter> => {
    const DexalotRouter = await ethers.getContractFactory("DexalotRouter");
    const dexalotRouter: DexalotRouter = await upgrades.deployProxy(DexalotRouter, [owner.address], {kind: "uups"}) as DexalotRouter;
    await dexalotRouter.setAllowedRFQ(mainnetRFQ.address, true);
    await mainnetRFQ.setTrustedForwarder(dexalotRouter.address);
    return dexalotRouter;
}

export const deployAlotOFT = async (lzEndpointAddress: string, alotToken: MockToken): Promise<AlotOFT> => {
    const {owner} = await getAccounts();
    const name = await alotToken.name();
    const symbol = await alotToken.symbol();
    const AlotOFT = await ethers.getContractFactory("AlotOFT") ;
    const alotOFT: AlotOFT = await AlotOFT.deploy(name, symbol, lzEndpointAddress, owner.address) as AlotOFT;
    return alotOFT;
}

export const deployAlotOFTAdapter = async (lzEndpointAddress: string, alotToken: MockToken): Promise<AlotOFTAdapter> => {
    const {owner} = await getAccounts();

    const AlotOFTAdapter = new AlotOFTAdapter__factory(owner);
    const alotOFTAdapter: AlotOFTAdapter = await AlotOFTAdapter.deploy(alotToken.address, lzEndpointAddress, owner.address) as AlotOFTAdapter;
    return alotOFTAdapter;
}

export const deployDexalotTokenOFT = async (lzEndpointAddress: string): Promise<DexalotTokenOFT> => {
    const {owner} = await getAccounts();

    const DexalotTokenOFT = await ethers.getContractFactory("DexalotTokenOFT") ;
    const dexalotTokenOFT: DexalotTokenOFT = await DexalotTokenOFT.deploy("Dexalot Token", "DXTR", lzEndpointAddress, owner.address) as DexalotTokenOFT;
    return dexalotTokenOFT;
}

export const deployDexalotTokenOFTMinter = async (lzEndpointAddress: string): Promise<DexalotTokenOFTMinter> => {
    const {owner, treasurySafe} = await getAccounts();

    const DexalotTokenOFTMinter = await ethers.getContractFactory("DexalotTokenOFTMinter") ;
    const dexalotTokenOFTMinter: DexalotTokenOFTMinter = await DexalotTokenOFTMinter.deploy("Dexalot Token", "DXTR", lzEndpointAddress, owner.address, treasurySafe.address) as DexalotTokenOFTMinter;
    return dexalotTokenOFTMinter;
}

export const deployInventoryManager = async (portfolioBridgeSub: PortfolioBridgeSub): Promise<InventoryManager> => {
    const InventoryManager = await ethers.getContractFactory("InventoryManager") ;
    const inventoryManager: InventoryManager = await upgrades.deployProxy(InventoryManager, [portfolioBridgeSub.address]) as InventoryManager;
    return inventoryManager;
}

export const addToken = async (portfolioMain: PortfolioMain , portfolioSub: PortfolioSub, token: MockToken | MockWrappedToken, gasSwapRatio: number, auctionMode = 0, usedForGasSwap=false, bridgeFee=0, subnetSymbol="",subBridgeFee=0): Promise<void> => {

    const tokenDecimals = await token.decimals();
    const sourceChainID = await portfolioMain.getChainId();
    const symbol = await token.symbol();
    const tokenSymbol = Utils.fromUtf8(symbol);
    subnetSymbol = subnetSymbol === "" ? symbol : subnetSymbol;


    await portfolioMain.addToken(tokenSymbol, token.address,  tokenDecimals, tokenDecimals
        , Utils.parseUnits(bridgeFee.toString(), tokenDecimals), Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals), tokenDecimals));

    await portfolioMain.setBridgeParam(tokenSymbol, Utils.parseUnits(bridgeFee.toString(), tokenDecimals),
        Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals), tokenDecimals), usedForGasSwap);


    await addTokenToPortfolioSub(portfolioSub, symbol, subnetSymbol, token.address, tokenDecimals
        , sourceChainID, gasSwapRatio, auctionMode, usedForGasSwap, subBridgeFee);
}

export const addTokenToPortfolioSub = async (portfolioSub: PortfolioSub, tokenSymbol: string, subnetSymbol: string, tokenAddress: string, tokenDecimals: number,
    sourceChainID: number, gasSwapRatio: number, auctionMode = 0, usedForGasSwap = false, bridgeFee = 0): Promise<void> => {
        tokenSymbol = Utils.fromUtf8(tokenSymbol);
        subnetSymbol= Utils.fromUtf8(subnetSymbol);
        await portfolioSub.addToken(tokenSymbol, tokenAddress, sourceChainID, tokenDecimals, tokenDecimals, auctionMode,
            Utils.parseUnits(bridgeFee.toString(), tokenDecimals), Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals), tokenDecimals), subnetSymbol);

        if(usedForGasSwap || bridgeFee >0 ) {
            await portfolioSub.setBridgeParam(subnetSymbol, Utils.parseUnits(bridgeFee.toString(),tokenDecimals),
                    Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals),tokenDecimals) , usedForGasSwap)
        }
}


export const addTokenToPortfolioMain = async (portfolio: PortfolioMain , token: MockToken, gasSwapRatio: number, usedForGasSwap=false, bridgeFee=0): Promise<void> => {
    const tokenDecimals = await token.decimals();

    await portfolio.addToken(Utils.fromUtf8(await token.symbol()), token.address, tokenDecimals, tokenDecimals,
        Utils.parseUnits(bridgeFee.toString(), tokenDecimals), Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals), tokenDecimals));

    if(usedForGasSwap || bridgeFee >0 ) {
        await portfolio.setBridgeParam(Utils.fromUtf8(await token.symbol()), Utils.parseUnits(bridgeFee.toString(),tokenDecimals),
                Utils.parseUnits(gasSwapRatio.toFixed(tokenDecimals),tokenDecimals) , usedForGasSwap)
    }
}


export const deployLZV2App = async (remoteLZEndpoint: Contract, isMockApp = false): Promise<LzV2App> => {
    const {owner} = await getAccounts();

    const LZV2App = await ethers.getContractFactory(isMockApp ? "CelerMock" : "LzV2App");
    const lzV2App = await LZV2App.deploy(remoteLZEndpoint.address, owner.address);
    return lzV2App as LzV2App;
}


export const deployPortfolioBridge = async (lzV2App: LzV2App, portfolio: PortfolioMain | PortfolioSub): Promise<PortfolioBridgeMain | PortfolioBridgeSub> => {
    const {admin, owner} = await getAccounts();

    let PortfolioBridge: ContractFactory;
    let portfolioBridge;

    if (await portfolio.native() === Utils.fromUtf8('ALOT')) {
        //Subnet PortfolioBridge
        PortfolioBridge = await ethers.getContractFactory("PortfolioBridgeSub") ;
        portfolioBridge = await upgrades.deployProxy(
            PortfolioBridge, [lzBridge, lzV2App.address, owner.address]) as PortfolioBridgeSub;
        await portfolioBridge.setDefaultDestinationChain(cChain.chainListOrgId);
    } else {
        PortfolioBridge = await ethers.getContractFactory("PortfolioBridgeMain") ;
        portfolioBridge = await upgrades.deployProxy(
            PortfolioBridge, [lzBridge, lzV2App.address, owner.address]) as PortfolioBridgeMain;
        await portfolioBridge.setDefaultDestinationChain(dexalotSubnet.chainListOrgId);
    }

    await portfolioBridge.setPortfolio(portfolio.address);
    await lzV2App.setPortfolioBridge(portfolioBridge.address);

    await admin.sendTransaction({
        to: portfolioBridge.address,
        value: ethers.utils.parseEther("100"),
    });

    await portfolio.setPortfolioBridge(portfolioBridge.address);

    return portfolioBridge;
}

export const deployMockSolana = async () => {
    const lzEndpointSolana = await deployLZEndpoint(solChain.lzChainId);
    const lzV2AppSolana = await deployLZV2App(lzEndpointSolana);
    const PBridgeSolana = await ethers.getContractFactory("SolPortfolioBridgeMock");
    const pBridgeSolana = await PBridgeSolana.deploy(lzV2AppSolana.address);
    await lzV2AppSolana.setPortfolioBridge(pBridgeSolana.address);
    return {lzEndpointSolana, lzV2AppSolana, pBridgeSolana};
}

export const setRemoteBridges = async (
    sourcePortfolioBridge: PortfolioBridgeMain | SolPortfolioBridgeMock,
    destinationPorfolioBridge: PortfolioBridgeMain | SolPortfolioBridgeMock,
    sourceLzEndPoint: Contract,
    destLzEndPoint: Contract,
    sourceLzApp: LzV2App,
    destLzApp: LzV2App,
    sourceChain:any,
    remoteChain: any,
    userPaysFeeA: boolean = false,
    userPaysFeeB: boolean = false,
    maxDestinationGas = maxGas.PortfolioMain,
    bridge = 0
 ) => {

    if (isCoverage) {
        maxDestinationGas = 1_000_000;
    }
    const options = Options.newOptions().addExecutorLzReceiveOption(maxDestinationGas, 0).toHex();
    const enforcedOptionsRemote = [0, 1, 2].map((i) => {return {
        options: options,
        msgType: i,
        eid: remoteChain.lzChainId,
    }})
    const enforcedOptionsSource = [0, 1, 2].map((i) => {return {
        options: options,
        msgType: i,
        eid: sourceChain.lzChainId,
    }})
    const bytes32SourceAddr = ethers.utils.zeroPad(sourceLzApp.address, 32);
    const bytes32DestAddr = ethers.utils.zeroPad(destLzApp.address, 32);
    await sourcePortfolioBridge.setTrustedRemoteAddress(bridge, remoteChain.chainListOrgId, ethers.utils.hexZeroPad(ethers.utils.hexlify(remoteChain.lzChainId), 32), bytes32DestAddr, userPaysFeeA);
    // console.log("Setting portfolioBridgeSub dest id" , cChain.lzChainId, "Remote addr",portfolioBridgeMain.address)
    // const results = await portfolioBridgeSub.remoteParams(cChain.lzChainId);
    // console.log(results.lzRemoteChainId, results.chainListOrgChainId, results.gasForDestination);
    //TODO check to see if it is already set. Ignore if it is.
    await sourceLzEndPoint.setDestLzEndpoint(
        destLzApp.address,
        destLzEndPoint.address
    )
    await sourceLzApp.setPeer(remoteChain.lzChainId, bytes32DestAddr);
    await sourceLzApp.setEnforcedOptions(enforcedOptionsRemote);
    await destinationPorfolioBridge.setTrustedRemoteAddress(bridge, sourceChain.chainListOrgId, ethers.utils.hexZeroPad(ethers.utils.hexlify(sourceChain.lzChainId), 32), bytes32SourceAddr, userPaysFeeB);
    // console.log("Setting portfolioBridgeMain dest id", dexalotSubnet.lzChainId, "Remote addr",portfolioBridgeSub.address)
    await destLzEndPoint.setDestLzEndpoint(
        sourceLzApp.address,
        sourceLzEndPoint.address
    )
    await destLzApp.setPeer(sourceChain.lzChainId, bytes32SourceAddr);
    await destLzApp.setEnforcedOptions(enforcedOptionsSource);
}

export const deployTradePairs = async (orderBooks: OrderBooks, portfolio: PortfolioSub, exchange: ExchangeSub): Promise<TradePairs> => {
    const TradePairs = await ethers.getContractFactory("TradePairs") as TradePairs__factory;
    const tradePairs: TradePairs = await upgrades.deployProxy(TradePairs, [orderBooks.address, portfolio.address]) as TradePairs;
    await tradePairs.grantRole(await tradePairs.DEFAULT_ADMIN_ROLE(), exchange.address);
    await tradePairs.grantRole(await tradePairs.EXCHANGE_ROLE(), exchange.address);
    await portfolio.grantRole(await portfolio.EXECUTOR_ROLE(), tradePairs.address);

    await exchange.setTradePairs(tradePairs.address);
    await orderBooks.setTradePairs(tradePairs.address);

    return tradePairs;
}

export const deployPortfolioMinterMock = async (portfolio: PortfolioSub, nativeMinterAddress: string): Promise<PortfolioMinterMock> => {
    const {admin} = await getAccounts();

    const PortfolioMinterMock = await ethers.getContractFactory("PortfolioMinterMock") as PortfolioMinterMock__factory;
    const portfolioMinterMock: PortfolioMinterMock = await upgrades.deployProxy(PortfolioMinterMock, [portfolio.address, nativeMinterAddress]) as PortfolioMinterMock;

    await portfolio.setPortfolioMinter(portfolioMinterMock.address);

    await admin.sendTransaction({
        to: portfolioMinterMock.address,
        value: ethers.utils.parseEther("100"), // Sends exactly 100 ALOT
    });

    return portfolioMinterMock;
}

export const deployPortfolioMinterReal = async (portfolio: PortfolioSub): Promise<PortfolioMinter> => {
    const {admin} = await getAccounts();

    const PortfolioMinter = await ethers.getContractFactory("PortfolioMinter");
    const NativeMinterMock = await ethers.getContractFactory("NativeMinterMock");
    const nativeMinterMock: NativeMinterMock = await NativeMinterMock.deploy() as NativeMinterMock;
    const portfolioMinter: PortfolioMinterMock = await upgrades.deployProxy(PortfolioMinter, [portfolio.address, nativeMinterMock.address]) as PortfolioMinterMock;

    await portfolio.setPortfolioMinter(portfolioMinter.address);

    await admin.sendTransaction({
        to: nativeMinterMock.address,
        value: ethers.utils.parseEther("100"), // Sends exactly 100 ALOT
    });

    return portfolioMinter;
}

export const deployGasStation = async (portfolio: PortfolioSub): Promise<GasStation> => {
    const {admin, treasurySafe} = await getAccounts();

    const GasStation = await ethers.getContractFactory("GasStation") as GasStation__factory;
    const gasStation: GasStation = await upgrades.deployProxy(GasStation, [portfolio.address]) as GasStation;

    await portfolio.setGasStation(gasStation.address);

    await portfolio.setTreasury(treasurySafe.address);

    await admin.sendTransaction({
        to: gasStation.address,
        value: ethers.utils.parseEther("100"), // Sends exactly 100 ALOT
    });

    return gasStation;
}

export const deployExchangeSub = async (portfolio: PortfolioSub, orderBooks: OrderBooks): Promise<ExchangeSub> => {
    const {admin, treasurySafe} = await getAccounts();

    const ExchangeSub = await ethers.getContractFactory("ExchangeSub") as ExchangeSub__factory;
    const exchangeSub: ExchangeSub = await upgrades.deployProxy(ExchangeSub) as ExchangeSub;

    await portfolio.grantRole(await portfolio.DEFAULT_ADMIN_ROLE(), exchangeSub.address);

    await exchangeSub.addAdmin(admin.address);
    await exchangeSub.addAdmin(treasurySafe.address);

    await exchangeSub.addAuctionAdmin(treasurySafe.address);

    await exchangeSub.setPortfolio(portfolio.address);
    await exchangeSub.setOrderBooks(orderBooks.address);

    return exchangeSub;
}

export const deployExchangeMain = async (portfolio: PortfolioMain, mainnetRFQ : MainnetRFQ): Promise<ExchangeMain> => {
    const {admin, treasurySafe} = await getAccounts();

    const ExchangeMain = await ethers.getContractFactory("ExchangeMain") as ExchangeMain__factory;
    const exchangeMain: ExchangeMain = await upgrades.deployProxy(ExchangeMain) as ExchangeMain;

    await exchangeMain.setPortfolio(portfolio.address);
    await portfolio.grantRole(await portfolio.DEFAULT_ADMIN_ROLE(), exchangeMain.address);

    await exchangeMain.setMainnetRFQ(mainnetRFQ.address);
    await mainnetRFQ.grantRole(await mainnetRFQ.DEFAULT_ADMIN_ROLE(), exchangeMain.address);

    await exchangeMain.addAdmin(admin.address);
    await exchangeMain.addAdmin(treasurySafe.address);

    await exchangeMain.addAuctionAdmin(treasurySafe.address);
    return exchangeMain;
}

export const deployStaking = async (stakingToken: string, rewardToken: string, rewardRate: number, duration: number): Promise<Staking> => {
    const Staking = await ethers.getContractFactory("Staking") as Staking__factory;
    const staking: Staking = await upgrades.deployProxy(Staking, [stakingToken, rewardToken, rewardRate, duration]) as Staking;

    return staking;
}

export const deployTokenVestingCloneFactory = async (): Promise<TokenVestingCloneFactory> => {
    const TokenVestingCloneFactory = await ethers.getContractFactory("TokenVestingCloneFactory");  //as TokenVestingCloneFactory__factory;
    const tokenVestingCloneFactory: TokenVestingCloneFactory = await TokenVestingCloneFactory.deploy() as TokenVestingCloneFactory;

    return tokenVestingCloneFactory;
}

// Only deploys a mainnet & Dexalot subnet for dual chain testing
// Default chain deployed is cChain
// Also deploys AvalancheYieldAdapter (BENQI + Aave V4 router) for yield testing
// Is also used for BnbChain & Subnet testing
export const deployCompleteAvaxPortfolio = async (addMainnetAlot= false): Promise<PortfolioAvaxContracts> => {
    debugLog("\n=== [Deploy] deployCompleteAvaxPortfolio (C-Chain + Dexalot Subnet) ===");
    const gasSwap = { avax: 0.01, arb: 0.001, gun: 1 };
    const bridgeFee = { avax: "0", arb: "0", gun: "0" };
    const portfolioMainnetBundle = await deployPortfolioMain(cChain);
    const portfolioMain = portfolioMainnetBundle.portfolioMain;

    // Avalanche C-Chain (AvalancheYieldAdapter: BENQI + Aave V3 + Aave V4 router, wavax = AddressZero)
    const { avalancheYieldAdapter, mockQiAvax, mockAaveV3Pool, mockAaveV3Provider, mockAaveV4Hub, mockAaveV4Spoke } =
        await deployAvalancheYieldAdapter(portfolioMainnetBundle.portfolioMain, ethers.constants.AddressZero);
    await portfolioMainnetBundle.portfolioMain.setYieldStakeBps(cChain.nativeBytes32, 8000); // 80% AVAX staked
    debugLog(`[Deploy] C-Chain AVAX yieldStakeBps set to 8000`);

    const portfolioSub = await deployPortfolioSub(dexalotSubnet.native);
    const portfolioSubHelper = await deployPortfolioSubHelper();
    await portfolioSub.setPortfolioSubHelper(portfolioSubHelper.address);
    debugLog(`[Deploy] PortfolioSubHelper deployed & wired @ ${portfolioSubHelper.address}`);

    await portfolioSubHelper.addAdminAccountForRates(await portfolioSub.feeAddress(), "Fee Address");
    await portfolioSubHelper.addAdminAccountForRates(await portfolioSub.getTreasury(), "Treasury Address");

    debugLog(`[Deploy] Deploying LZ Endpoints, LzV2Apps & PortfolioBridges (C-Chain <-> Subnet)...`);
    const lzEndpointMainnet = await deployLZEndpoint(cChain.lzChainId);
    const lzEndpointSub = await deployLZEndpoint(dexalotSubnet.lzChainId);

    const lzV2AppMainnet = await deployLZV2App(lzEndpointMainnet);
    const portfolioBridgeMainnet = await deployPortfolioBridge(lzV2AppMainnet, portfolioMain) as PortfolioBridgeMain;
    const lzV2AppSubnet = await deployLZV2App(lzEndpointSub);
    const portfolioBridgeSub = await deployPortfolioBridge(lzV2AppSubnet, portfolioSub) as PortfolioBridgeSub;
    const delayedTransfers = await deployDelayedTransfers(portfolioBridgeSub);
    await portfolioBridgeSub.setDelayedTransfer(delayedTransfers.address);
    const inventoryManager = await deployInventoryManager(portfolioBridgeSub);
    await portfolioBridgeSub.setInventoryManager(inventoryManager.address);
    debugLog(`[Deploy]   BridgeMain @ ${portfolioBridgeMainnet.address} | BridgeSub @ ${portfolioBridgeSub.address}`);
    debugLog(`[Deploy]   DelayedTransfers @ ${delayedTransfers.address} | InventoryManager @ ${inventoryManager.address}`);

    await setRemoteBridges(portfolioBridgeMainnet, portfolioBridgeSub, lzEndpointMainnet, lzEndpointSub, lzV2AppMainnet, lzV2AppSubnet, cChain, dexalotSubnet);
    debugLog(`[Deploy] Remote bridges wired (C-Chain <-> Subnet)`);

    await addMainnetNativeCoin(portfolioMain, portfolioSub, cChain, gasSwap.avax, bridgeFee.avax);
    debugLog(`[Deploy] Native coin AVAX configured (gasSwap=${gasSwap.avax})`);

    const { other1, owner } = await getAccounts()
    const mainnetRFQ = await deployMainnetRFQ(other1, portfolioBridgeMainnet);
    const dexalotRouter = await deployDexalotRouter(owner, mainnetRFQ);
    debugLog(`[Deploy] MainnetRFQ @ ${mainnetRFQ.address} | DexalotRouter @ ${dexalotRouter.address}`);

    const alot_token_symbol = "ALOT";
    const alot_token_decimals = 18;
    const ALOT = Utils.fromUtf8(alot_token_symbol);
    const alot = await deployMockToken(alot_token_symbol, alot_token_decimals);

    if (addMainnetAlot) {
        //ALOT needs to be added to PortfolioMain with the proper address which will also set its gasSwapRatio to 1
        await portfolioMain.addToken(ALOT, alot.address,  alot_token_decimals, alot_token_decimals, '0', ethers.utils.parseUnits('1', alot_token_decimals));
        // ALOT is automatically added and its swap ratio set to 1 in the Portfoliosub contract initialization
        // BUT ALOT needs to be added to PortfolioBridge independently with the Mainnet Address
        // PortfolioSub.addToken will ignore the call because it already has ALOT in its tokenList
        await portfolioBridgeSub.addToken(ALOT, alot.address, cChain.chainListOrgId, alot_token_decimals, alot_token_decimals, 0, ALOT, 0);
        debugLog(`[Deploy] Mainnet ALOT added @ ${alot.address}`);
    }

    const gasStation = await deployGasStation(portfolioSub);
    const portfolioMinter = await deployPortfolioMinterMock(portfolioSub, ethers.constants.AddressZero);
    debugLog(`[Deploy] GasStation @ ${gasStation.address} | PortfolioMinter @ ${portfolioMinter.address}`);

    // Fees go to the FeeCollector rather than an EOA, so every fixture based test exercises the real
    // path end to end: trade -> safeTransferFee -> collector -> closeEpoch -> treasury + buyback vault.
    // alot is a MockToken standing in for the mainnet ALOT the burner would hold. That is enough to
    // construct the burner and to test the bridge leg, but not to call burn().
    const { feeCollector, buybackVault, alotBurner } =
        await deployFeeTreasury(portfolioSub, portfolioSubHelper, alot.address);

    debugLog(`=== [Deploy] deployCompleteAvaxPortfolio complete ===\n`);

    return {
        portfolioMain: portfolioMain,
        wrappedNative: portfolioMainnetBundle.wrappedNative,
        portfolioSub,
        gasStation,
        portfolioMinter,
        delayedTransfers,
        inventoryManager,
        portfolioSubHelper,
        portfolioBridgeMainnet: portfolioBridgeMainnet,
        portfolioBridgeSub,
        lzEndpointMainnet: lzEndpointMainnet,
        lzEndpointSub,
        lzAppMainnet: lzV2AppMainnet,
        lzAppSub: lzV2AppSubnet,
        mainnetRFQ: mainnetRFQ,
        dexalotRouter,
        alot,
        feeCollector,
        buybackVault,
        alotBurner,
        avalancheYieldAdapter,
        mockQiAvax,
        mockAaveV3Pool,
        mockAaveV3Provider,
        mockAaveV4Hub,
        mockAaveV4Spoke
    }
}

// TODO Do this with 1 inner loops
export const deployCompleteMultiChainPortfolio = async (addAvaxChainAlot= false ): Promise<MultiPortfolioContracts> => {
    debugLog("\n=== [Deploy] deployCompleteMultiChainPortfolio (Avax, Arb, Base, Gun + Subnet) ===");

    const gasSwap = { avax: 0.01, arb: 0.001, base:0.001 , gun: 1 };
    const bridgeFee = { avax: "0", arb: "0", base: "0", gun: "0" };

    const portfolioAvax = await deployCompleteAvaxPortfolio(addAvaxChainAlot);

    const portfolioArb = await deployPortfolioMain(arbitrumChain, true);
    const portfolioBase = await deployPortfolioMain(baseChain, true);
    const portfolioGun = await deployPortfolioMain(gunzillaSubnet);

    debugLog(`[Deploy] Deploying LZ Endpoints, LzV2Apps & PortfolioBridges (Arb, Base, Gun)...`);
    const lzEndpointArb = await deployLZEndpoint(arbitrumChain.lzChainId);
    const lzEndpointBase = await deployLZEndpoint(baseChain.lzChainId);
    const lzEndpointGun = await deployLZEndpoint(gunzillaSubnet.lzChainId);

    const lzV2AppArb = await deployLZV2App(lzEndpointArb);
    const portfolioBridgeArb = await deployPortfolioBridge(lzV2AppArb, portfolioArb.portfolioMain) as PortfolioBridgeMain;
    const lzV2AppBase = await deployLZV2App(lzEndpointBase);
    const portfolioBridgeBase = await deployPortfolioBridge(lzV2AppBase, portfolioBase.portfolioMain) as PortfolioBridgeMain;
    const lzV2AppGun = await deployLZV2App(lzEndpointGun);
    const portfolioBridgeGun = await deployPortfolioBridge(lzV2AppGun, portfolioGun.portfolioMain) as PortfolioBridgeMain;
    debugLog(`[Deploy]   BridgeArb @ ${portfolioBridgeArb.address} | BridgeBase @ ${portfolioBridgeBase.address} | BridgeGun @ ${portfolioBridgeGun.address}`);

    // Restrict native deposits on Arb & Base now that portfolioBridge is wired
    await portfolioArb.portfolioMain.pause();
    await portfolioArb.portfolioMain.removeToken(arbitrumChain.nativeBytes32, arbitrumChain.chainListOrgId);
    await portfolioArb.portfolioMain.unpause();

    await portfolioBase.portfolioMain.pause();
    await portfolioBase.portfolioMain.removeToken(baseChain.nativeBytes32, baseChain.chainListOrgId);
    await portfolioBase.portfolioMain.unpause();
    debugLog(`[Deploy] Native deposits restricted on Arb & Base (ERC-20 wrapped native only)`);

    // Mainnets to Subnet
    await setRemoteBridges(portfolioBridgeArb, portfolioAvax.portfolioBridgeSub, lzEndpointArb, portfolioAvax.lzEndpointSub, lzV2AppArb, portfolioAvax.lzAppSub, arbitrumChain, dexalotSubnet, true);
    await setRemoteBridges(portfolioBridgeGun, portfolioAvax.portfolioBridgeSub, lzEndpointGun, portfolioAvax.lzEndpointSub, lzV2AppGun, portfolioAvax.lzAppSub, gunzillaSubnet, dexalotSubnet, true);
    await setRemoteBridges(portfolioBridgeBase, portfolioAvax.portfolioBridgeSub, lzEndpointBase, portfolioAvax.lzEndpointSub, lzV2AppBase, portfolioAvax.lzAppSub, baseChain, dexalotSubnet, true);

    // Mainnets to Gun
    await setRemoteBridges(portfolioAvax.portfolioBridgeMainnet, portfolioBridgeGun, portfolioAvax.lzEndpointMainnet, lzEndpointGun, portfolioAvax.lzAppMainnet, lzV2AppGun, cChain, gunzillaSubnet);
    await setRemoteBridges(portfolioBridgeArb, portfolioBridgeGun, lzEndpointArb, lzEndpointGun, lzV2AppArb, lzV2AppGun, arbitrumChain, gunzillaSubnet);
    await setRemoteBridges(portfolioBridgeBase, portfolioBridgeGun, lzEndpointBase, lzEndpointGun, lzV2AppBase, lzV2AppGun, baseChain, gunzillaSubnet);

    //Arb to Avax Link
    await setRemoteBridges(portfolioBridgeArb, portfolioAvax.portfolioBridgeMainnet, lzEndpointArb, portfolioAvax.lzEndpointMainnet, lzV2AppArb, portfolioAvax.lzAppMainnet, arbitrumChain, cChain);
    debugLog(`[Deploy] All multi-chain remote bridges wired`);

    await portfolioBridgeGun.setUserPaysFeeForDestination(lzBridge, cChain.chainListOrgId, true);
    await portfolioBridgeGun.setUserPaysFeeForDestination(lzBridge, arbitrumChain.chainListOrgId, true);
    await portfolioBridgeGun.setUserPaysFeeForDestination(lzBridge, baseChain.chainListOrgId, true);

    await addMainnetNativeCoin(portfolioArb.portfolioMain, portfolioAvax.portfolioSub, arbitrumChain, gasSwap.arb, bridgeFee.arb);
    await addMainnetNativeCoin(portfolioBase.portfolioMain, portfolioAvax.portfolioSub, baseChain, gasSwap.base, bridgeFee.base);
    await addMainnetNativeCoin(portfolioGun.portfolioMain, portfolioAvax.portfolioSub, gunzillaSubnet, gasSwap.gun, bridgeFee.gun);
    debugLog(`[Deploy] Native coins registered on PortfolioSub for Arb, Base & Gun`);

    const { other1 } = await getAccounts()

    // 1. Deploy and wire unified AaveYieldAdapter (V3 + V4) to Arbitrum PortfolioMain (registers WETH -> Aave V3)
    await deployAaveYieldAdapter(portfolioArb, { enableV3: true, enableV4: true, defaultWethVenue: "V3" });

    // 2. Enable 80% staking for WETH on Arbitrum PortfolioMain
    await portfolioArb.portfolioMain.setYieldStakeBps(arbitrumChain.wNativeBytes32, 8000);
    debugLog(`[Deploy] Arb WETH yieldStakeBps set to 8000`);

    // 3. Deploy and wire unified AaveYieldAdapter (V4-only mode) to Base PortfolioMain (registers WETHB -> Aave V4)
    await deployAaveYieldAdapter(portfolioBase, { enableV3: false, enableV4: true, defaultWethVenue: "V4" });

    // 4. Enable 80% staking for WETHB on Base PortfolioMain
    await portfolioBase.portfolioMain.setYieldStakeBps(baseChain.wNativeBytes32, 8000);
    debugLog(`[Deploy] Base WETHB yieldStakeBps set to 8000`);

    const mainnetRFQArb = await deployMainnetRFQ(other1, portfolioBridgeArb);
    const mainnetRFQBase = await deployMainnetRFQ(other1, portfolioBridgeBase) ;
    const mainnetRFQGun = await deployMainnetRFQ(other1, portfolioBridgeGun) ;
    debugLog(`[Deploy] MainnetRFQs deployed -> Arb @ ${mainnetRFQArb.address} | Base @ ${mainnetRFQBase.address} | Gun @ ${mainnetRFQGun.address}`);
    debugLog(`=== [Deploy] deployCompleteMultiChainPortfolio complete ===\n`);

    return {
        portfolioAvax: portfolioAvax,
        portfolioArb: portfolioArb,
        portfolioBase: portfolioBase,
        portfolioGun: portfolioGun,
        portfolioSub: portfolioAvax.portfolioSub,
        gasStation: portfolioAvax.gasStation,
        inventoryManager: portfolioAvax.inventoryManager,
        portfolioMinter: portfolioAvax.portfolioMinter,
        portfolioBridgeAvax: portfolioAvax.portfolioBridgeMainnet,
        portfolioBridgeArb,
        portfolioBridgeBase,
        portfolioBridgeGun,
        portfolioBridgeSub: portfolioAvax.portfolioBridgeSub,
        portfolioSubHelper: portfolioAvax.portfolioSubHelper,
        lzEndpointAvax: portfolioAvax.lzEndpointMainnet,
        lzEndpointArb,
        lzEndpointBase,
        lzEndpointGun,
        lzEndpointSub: portfolioAvax.lzEndpointSub,
        lzAppAvax: portfolioAvax.lzAppMainnet,
        lzAppArb: lzV2AppArb,
        lzAppBase: lzV2AppBase,
        lzAppGun: lzV2AppGun,
        lzAppSub: portfolioAvax.lzAppSub,
        mainnetRFQAvax: portfolioAvax.mainnetRFQ,
        mainnetRFQArb,
        mainnetRFQBase,
        mainnetRFQGun,
        alot: portfolioAvax.alot,
    }
}

// Sets-up the native coin of the mainnet chain properly. Mainnet native is added to PortfolioMain at initialization automatically. Hence no need to do it here
export const addMainnetNativeCoin = async(portfolioMain: PortfolioMain, portfolioSub: PortfolioSub, chainDetails:any,  gasSwap:number, bridgeFee: string, auctionMode=0) => {
    if (await portfolioMain.nativeDepositsRestricted()) {
        const wAddr = await portfolioMain.getToken(chainDetails.wNativeBytes32);
        //console.log ("addMainnetNativeCoin",wAddr, chainDetails.wrappedNative ,chainDetails.native)
        await portfolioSub.addToken(chainDetails.wNativeBytes32, wAddr, chainDetails.chainListOrgId, chainDetails.evm_decimals, chainDetails.evm_decimals, auctionMode,
            Utils.parseUnits(bridgeFee, chainDetails.evm_decimals), Utils.parseUnits(gasSwap.toString(), chainDetails.evm_decimals), chainDetails.nativeBytes32);
        return;
    }
    // Set the swap Ratio for AVAX in main at deployment
    await portfolioMain.setBridgeParam(chainDetails.nativeBytes32, Utils.parseUnits(bridgeFee, chainDetails.evm_decimals), Utils.parseUnits(gasSwap.toString(), chainDetails.evm_decimals ), true);
    // Add Avax to portfolioSub that also sets its gasSwapRatio
    await portfolioSub.addToken(chainDetails.nativeBytes32, ethers.constants.AddressZero, chainDetails.chainListOrgId, chainDetails.evm_decimals, chainDetails.evm_decimals, auctionMode
        , Utils.parseUnits(bridgeFee, chainDetails.evm_decimals), Utils.parseUnits(gasSwap.toString(), chainDetails.evm_decimals ), chainDetails.nativeBytes32);
}

export const addBaseAndQuoteTokens = async (portfolioMain: PortfolioMain, portfolioSub: PortfolioSub, baseSymbol: string, baseAddr: string, baseDecimals: number, quoteSymbol: string, quoteAddr: string, quoteDecimals:number,  mode: number): Promise<void> => {

    const auctionMode: any = mode;

    // add token to portfolio subnet - don't add if it is the native ALOT or AVAX on subnet as they are already added
    if (baseSymbol != Utils.fromUtf8("ALOT") && baseSymbol != Utils.fromUtf8("AVAX")) {
        //console.log ("Adding base to Sub" , baseSymbol);
        await portfolioSub.addToken(baseSymbol, baseAddr, cChain.chainListOrgId, baseDecimals, baseDecimals, auctionMode, '0', ethers.utils.parseUnits('0.5',baseDecimals), baseSymbol);
    }
    if (quoteSymbol != Utils.fromUtf8("ALOT") && quoteSymbol != Utils.fromUtf8("AVAX")){
        //console.log ("Adding quote to Sub" , quoteSymbol);
        await portfolioSub.addToken(quoteSymbol, quoteAddr, cChain.chainListOrgId, quoteDecimals, quoteDecimals, auctionMode, '0', ethers.utils.parseUnits('0.5',quoteDecimals), quoteSymbol);
    }

    // add token to portfolio mainnet - don't add if it is the native AVAX on mainnet as they are already added
    if (baseSymbol != Utils.fromUtf8("AVAX")) {
        //console.log ("Adding base to Main" , baseSymbol);
        await portfolioMain.addToken(baseSymbol, baseAddr, baseDecimals, baseDecimals, '0', ethers.utils.parseUnits('0.5',baseDecimals));
    }
    if (quoteSymbol != Utils.fromUtf8("AVAX")) {
        //console.log ("Adding quote to Main" , quoteSymbol);
        await portfolioMain.addToken(quoteSymbol, quoteAddr,quoteDecimals, quoteDecimals,'0', ethers.utils.parseUnits('0.5',quoteDecimals));
    }

}

//Using auctionadmin Account
export const addTradePairFromExchange = async (exchange: ExchangeSub, pair: any, pairSettings: any) => {
    const { auctionAdmin} = await getAccounts()
    const { baseSymbol, baseDecimals, quoteSymbol, quoteDecimals, tradePairId } = pair
    const { minTradeAmount, maxTradeAmount, mode } = pairSettings

    await exchange.connect(auctionAdmin).addTradePair(tradePairId, baseSymbol, baseDecimals,
            quoteSymbol, quoteDecimals, Utils.parseUnits(minTradeAmount.toString(), quoteDecimals),
            Utils.parseUnits(maxTradeAmount.toString(), quoteDecimals), mode);

}


export const addTradePair = async (exchangeSub: ExchangeSub, pair: any, pairSettings: any) => {
    const { owner } = await getAccounts()
    const { baseSymbol,  baseDisplayDecimals, quoteSymbol, quoteDisplayDecimals, quoteDecimals, tradePairId } = pair
    const { minTradeAmount, maxTradeAmount, mode } = pairSettings

    await exchangeSub.connect(owner).addTradePair(tradePairId, baseSymbol, baseDisplayDecimals,
        quoteSymbol, quoteDisplayDecimals,
        Utils.parseUnits(minTradeAmount.toString(), quoteDecimals),
        Utils.parseUnits(maxTradeAmount.toString(), quoteDecimals), mode);

}

export const depositNative = async (portfolio: PortfolioMain, from:SignerWithAddress, amount: string): Promise<any> => {
    const bf = await portfolio.getNativeBridgeFee(0)
    return await from.sendTransaction({to: portfolio.address, value: Utils.toWei(amount).add(bf),
        gasLimit: 2000000, maxFeePerGas: ethers.utils.parseUnits("5", "gwei")});

}

export const depositNativeWithContractCall = async (portfolio: PortfolioMain, from:SignerWithAddress, amount: string, bridgeProvider = lzBridge): Promise<any> => {
    const bf = await portfolio.getNativeBridgeFee(bridgeProvider)
    //return await from.sendTransaction({from: from.address, to: portfolio.address, value: Utils.toWei(amount)});
    return await portfolio.connect(from).depositNative (from.address, bridgeProvider, { value: Utils.parseUnits(amount, 18).add(bf), gasLimit: 1000000});
}



export const depositTokenOnBehalfOf = async (portfolio: PortfolioMain, from:SignerWithAddress, onBehalfOf:SignerWithAddress, token: MockToken | MockWrappedToken, tokenDecimals: number, tokenSymbol: string, amount: string, bridgeProvider = lzBridge): Promise<any> => {
    // Grant ON_BEHALF_ROLE to (from) prior to calling this function
    await token.connect(from).approve(portfolio.address, Utils.parseUnits(amount, tokenDecimals), {
        gasLimit: 2000000 //, maxFeePerGas: ethers.utils.parseUnits("5", "gwei"),
    });

    const bf = await portfolio.getNativeBridgeFee(bridgeProvider);

    return await portfolio.connect(from).depositToken(onBehalfOf.address, tokenSymbol, Utils.parseUnits(amount, tokenDecimals), bridgeProvider, {
        gasLimit: 2000000, value: bf //, maxFeePerGas: ethers.utils.parseUnits("5", "gwei"),
    });
}

export const depositToken = async (
    portfolio: PortfolioMain,
    from: SignerWithAddress,
    token: MockToken | MockWrappedToken,
    tokenDecimals: number,
    tokenSymbol: string,
    amount: string,
    bridgeProvider = lzBridge
): Promise<any> => {
    await token.connect(from).approve(portfolio.address, Utils.parseUnits(amount, tokenDecimals), {
        gasLimit: isCoverage ? 5000000 : 2000000,
    });

    const bf = await portfolio.getNativeBridgeFee(bridgeProvider);

    return await portfolio.connect(from).depositToken(from.address, tokenSymbol, Utils.parseUnits(amount, tokenDecimals), bridgeProvider, {
        gasLimit: isCoverage ? 6000000 : 2000000,
        value: bf,
    });
};

export const withdrawToken = async (
    portfolio: PortfolioSub,
    from: SignerWithAddress,
    tokenSymbol: string,
    tokenDecimals: number,
    amount: string,
    bridgeProvider = lzBridge
): Promise<any> => {
    const isCoverage = Boolean((process.env as any).SOLIDITY_COVERAGE || (global as any).__SOLIDITY_COVERAGE_RUNNING);
    return await (<any>portfolio).connect(from)["withdrawToken(address,bytes32,uint256,uint8,uint32)"](
        from.address,
        tokenSymbol,
        Utils.parseUnits(amount, tokenDecimals),
        bridgeProvider,
        cChain.chainListOrgId,
        {
            gasLimit: isCoverage ? 5000000 : 1000000,
            maxFeePerGas: ethers.utils.parseUnits("5", "gwei"),
        }
    );
};

export const withdrawTokenToDst = async (portfolio: PortfolioSub, from:SignerWithAddress, tokenSymbol: string, tokenDecimals: number, amount: string, dstChainId: number , bridgeProvider = lzBridge, options?: string): Promise<any> => {
    if (options) {
        return await (<any> portfolio).connect(from)["withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)"](
            from.address, Utils.addressToBytes32(from.address), tokenSymbol, Utils.parseUnits(amount, tokenDecimals), bridgeProvider, dstChainId, options
        );
    }
    return await (<any> portfolio).connect(from)["withdrawToken(address,bytes32,uint256,uint8,uint32)"]( from.address, tokenSymbol, Utils.parseUnits(amount, tokenDecimals), bridgeProvider, dstChainId);
}

// PortfolioBridge.getBridgeFee always quotes a DEPOSIT sized message. A CCTRADE payload carries an extra
// 20 bytes for the destination MainnetRFQ, so it quotes higher and funding an xChainSwap off the
// PortfolioBridge quote underpays it into PB-IUMF-01. Quote the bridge app directly for the CCTRADE type.
export const getCCTradeBridgeFee = async (lzApp: LzV2App, dstChainListOrgChainId: number): Promise<BigNumber> => {
    return lzApp["getBridgeFee(uint32,uint8)"](dstChainListOrgChainId, 2);
}

export const setHardhatBalance = async (trader: SignerWithAddress, newBalance: BigNumber) => {
    await ethers.provider.send("hardhat_setBalance", [
        trader.address,
        ethers.utils.hexValue(newBalance),
    ]);
};

export const setBridgeSubSettings = async (delayedTransfers: DelayedTransfers, settings: any) => {
    const {
        delayPeriod,
        epochLength,
        token,
        epochVolumeCap,
        delayThreshold
    } = settings;
    await delayedTransfers.setDelayPeriod(delayPeriod);
    await delayedTransfers.setEpochLength(epochLength);
    await delayedTransfers.setEpochVolumeCaps(
        [token],
        [epochVolumeCap]
    )
    await delayedTransfers.setDelayThresholds(
        [token],
        [delayThreshold]
    );
}

// ------------------------------------------------------------------------------------------------
// Yield Adapters: AvalancheYieldAdapter (C-Chain) & AaveYieldAdapter (Arbitrum One / Base)
// ------------------------------------------------------------------------------------------------

export interface AvalancheYieldRouterContracts {
    avalancheYieldAdapter: AvalancheYieldAdapter,
    mockQiAvax: MockQiAvax,
    mockAaveV3Pool: MockAaveV3Pool,
    mockAaveV3Provider: MockPoolAddressesProvider,
    mockAaveV4Hub: MockAaveV4Hub,
    mockAaveV4Spoke: MockAaveV4Spoke,
}

export const deployAvalancheYieldAdapter = async (
    portfolioMain: PortfolioMain,
    wavaxAddress: string = ethers.constants.AddressZero
): Promise<AvalancheYieldRouterContracts> => {
    debugLog(`[Deploy] AvalancheYieldAdapter (C-Chain Tri-Venue, wavax=${wavaxAddress})...`);
    const MockQiAvaxFactory = await ethers.getContractFactory("MockQiAvax");
    const mockQiAvax = (await MockQiAvaxFactory.deploy()) as MockQiAvax;
    await mockQiAvax.deployed();

    const MockAaveV3PoolFactory = await ethers.getContractFactory("MockAaveV3Pool");
    const mockAaveV3Pool = (await MockAaveV3PoolFactory.deploy()) as MockAaveV3Pool;
    await mockAaveV3Pool.deployed();

    const MockProviderFactory = await ethers.getContractFactory("MockPoolAddressesProvider");
    const mockAaveV3Provider = (await MockProviderFactory.deploy(
        mockAaveV3Pool.address,
        ethers.constants.AddressZero
    )) as MockPoolAddressesProvider;
    await mockAaveV3Provider.deployed();

    const MockAaveV4HubFactory = await ethers.getContractFactory("MockAaveV4Hub");
    const mockAaveV4Hub = (await MockAaveV4HubFactory.deploy()) as MockAaveV4Hub;
    await mockAaveV4Hub.deployed();

    const MockAaveV4SpokeFactory = await ethers.getContractFactory("MockAaveV4Spoke");
    const mockAaveV4Spoke = (await MockAaveV4SpokeFactory.deploy(mockAaveV4Hub.address)) as MockAaveV4Spoke;
    await mockAaveV4Spoke.deployed();

    const AvalancheYieldAdapterFactory = await ethers.getContractFactory("AvalancheYieldAdapter");
    const avalancheYieldAdapter = (await upgrades.deployProxy(
        AvalancheYieldAdapterFactory,
        [portfolioMain.address, mockAaveV3Provider.address, mockAaveV4Spoke.address],
        { kind: "transparent" }
    )) as AvalancheYieldAdapter;
    await avalancheYieldAdapter.deployed();

    if (wavaxAddress !== ethers.constants.AddressZero) {
        await avalancheYieldAdapter.setWavax(wavaxAddress);
    }

    // Wire router adapter to PortfolioMain
    await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);

    // Default native AVAX (address(0)) => BENQI qiAVAX (zero wrap/unwrap overhead)
    await avalancheYieldAdapter.setBenqiMarket(ethers.constants.AddressZero, mockQiAvax.address);
    debugLog(
        `[Deploy]   AvalancheYieldAdapter @ ${avalancheYieldAdapter.address} | qiAVAX @ ${mockQiAvax.address} | V3Pool @ ${mockAaveV3Pool.address} | Hub @ ${mockAaveV4Hub.address} | Spoke @ ${mockAaveV4Spoke.address}`
    );

    return {
        avalancheYieldAdapter,
        mockQiAvax,
        mockAaveV3Pool,
        mockAaveV3Provider,
        mockAaveV4Hub,
        mockAaveV4Spoke,
    };
};

export const addAvalancheAaveV3Market = async (
    portfolioMain: PortfolioMain,
    avalancheYieldAdapter: AvalancheYieldAdapter,
    mockAaveV3Pool: MockAaveV3Pool,
    token: MockToken | MockWrappedToken,
    aName: string,
    aSymbol: string,
    yieldStakeBps = 8000
): Promise<string> => {
    const sym = await token.symbol();
    const decimals = await token.decimals();
    await mockAaveV3Pool.initReserve(token.address, aName, aSymbol, decimals);

    await avalancheYieldAdapter.setAaveV3Token(token.address);
    if (yieldStakeBps > 0) {
        await portfolioMain.setYieldStakeBps(Utils.fromUtf8(sym), yieldStakeBps);
    }
    const aTokenAddr = (await mockAaveV3Pool.getReserveData(token.address)).aTokenAddress;
    debugLog(`[Deploy]   Added C-Chain Aave V3 market ${sym} -> ${aSymbol} @ ${aTokenAddr} (bps=${yieldStakeBps})`);
    return aTokenAddr;
};

export const deployAaveYieldAdapter = async (
    portfolioBundle: PortfolioMainBundle,
    options: { enableV3?: boolean; enableV4?: boolean; defaultWethVenue?: "V3" | "V4" | "NONE" } = {}
): Promise<AaveUnifiedYieldContracts> => {
    const { portfolioMain, wrappedNative: weth } = portfolioBundle;
    if (!weth) {
        throw new Error("deployAaveYieldAdapter requires portfolioBundle.wrappedNative to be deployed");
    }
    const enableV3 = options.enableV3 ?? true;
    const enableV4 = options.enableV4 ?? true;
    const defaultWethVenue = options.defaultWethVenue ?? (enableV3 ? "V3" : enableV4 ? "V4" : "NONE");

    let mockAavePool: MockAaveV3Pool | undefined;
    let addressesProvider: MockPoolAddressesProvider | undefined;
    let mockAaveV4Hub: MockAaveV4Hub | undefined;
    let mockAaveV4Spoke: MockAaveV4Spoke | undefined;

    if (enableV3) {
        const MockAaveV3PoolFactory = await ethers.getContractFactory("MockAaveV3Pool");
        mockAavePool = (await MockAaveV3PoolFactory.deploy()) as MockAaveV3Pool;
        await mockAavePool.deployed();
        await mockAavePool.initReserve(weth.address, "Aave WETH", "aWETH", 18);

        const MockProviderFactory = await ethers.getContractFactory("MockPoolAddressesProvider");
        addressesProvider = (await MockProviderFactory.deploy(
            mockAavePool.address,
            ethers.constants.AddressZero
        )) as MockPoolAddressesProvider;
        await addressesProvider.deployed();
    }

    if (enableV4) {
        const MockAaveV4HubFactory = await ethers.getContractFactory("MockAaveV4Hub");
        mockAaveV4Hub = (await MockAaveV4HubFactory.deploy()) as MockAaveV4Hub;
        await mockAaveV4Hub.deployed();

        const MockAaveV4SpokeFactory = await ethers.getContractFactory("MockAaveV4Spoke");
        mockAaveV4Spoke = (await MockAaveV4SpokeFactory.deploy(mockAaveV4Hub.address)) as MockAaveV4Spoke;
        await mockAaveV4Spoke.deployed();
        await mockAaveV4Spoke.initReserve(weth.address);
    }

    // Unlink any pre-existing adapter on portfolioMain once unwound
    const existingAdapterAddr = await portfolioMain.yieldAdapter();
    if (existingAdapterAddr !== ethers.constants.AddressZero) {
        const oldAd = await ethers.getContractAt("BaseYieldAdapter", existingAdapterAddr);
        await oldAd.withdrawPrincipalToPortfolio(weth.address);
    }

    const AaveYieldAdapterFactory = await ethers.getContractFactory("AaveYieldAdapter");
    const aaveYieldAdapter = (await upgrades.deployProxy(
        AaveYieldAdapterFactory,
        [
            portfolioMain.address,
            addressesProvider ? addressesProvider.address : ethers.constants.AddressZero,
            mockAaveV4Spoke ? mockAaveV4Spoke.address : ethers.constants.AddressZero,
        ],
        { kind: "transparent" }
    )) as AaveYieldAdapter;
    await aaveYieldAdapter.deployed();

    await portfolioMain.setYieldAdapter(aaveYieldAdapter.address);

    if (defaultWethVenue === "V3" && enableV3) {
        await aaveYieldAdapter.setAaveV3Token(weth.address);
    } else if (defaultWethVenue === "V4" && enableV4) {
        await aaveYieldAdapter.setAaveV4Token(weth.address);
    }

    portfolioBundle.aaveYieldAdapter = aaveYieldAdapter;
    if (mockAavePool) portfolioBundle.mockAavePool = mockAavePool;
    if (mockAaveV4Hub) portfolioBundle.mockAaveV4Hub = mockAaveV4Hub;
    if (mockAaveV4Spoke) portfolioBundle.mockAaveV4Spoke = mockAaveV4Spoke;

    return {
        aaveYieldAdapter,
        mockAavePool,
        addressesProvider,
        mockAaveV4Hub,
        mockAaveV4Spoke,
        weth,
    };
};

export const addAvalancheBenqiMarket = async (
    portfolioMain: PortfolioMain,
    avalancheYieldAdapter: AvalancheYieldAdapter,
    token: MockToken | MockWrappedToken,
    qiName: string,
    qiSymbol: string,
    yieldStakeBps = 8000
): Promise<MockQiToken> => {
    const sym = await token.symbol();
    const MockQiTokenFactory = await ethers.getContractFactory("MockQiToken");
    const mockQiToken = (await MockQiTokenFactory.deploy(token.address, qiName, qiSymbol)) as MockQiToken;
    await mockQiToken.deployed();

    await avalancheYieldAdapter.setBenqiMarket(token.address, mockQiToken.address);
    if (yieldStakeBps > 0) {
        await portfolioMain.setYieldStakeBps(Utils.fromUtf8(sym), yieldStakeBps);
    }
    debugLog(`[Deploy]   Added C-Chain BENQI market ${sym} -> ${qiSymbol} @ ${mockQiToken.address} (bps=${yieldStakeBps})`);
    return mockQiToken;
};

export const addAvalancheAaveV4Market = async (
    portfolioMain: PortfolioMain,
    avalancheYieldAdapter: AvalancheYieldAdapter,
    mockAaveV4Spoke: MockAaveV4Spoke,
    token: MockToken | MockWrappedToken,
    yieldStakeBps = 8000
): Promise<BigNumber> => {
    const sym = await token.symbol();
    await mockAaveV4Spoke.initReserve(token.address);
    const reserveId = await mockAaveV4Spoke.tokenToReserveId(token.address);

    await avalancheYieldAdapter.setAaveV4Token(token.address);
    if (yieldStakeBps > 0) {
        await portfolioMain.setYieldStakeBps(Utils.fromUtf8(sym), yieldStakeBps);
    }
    debugLog(`[Deploy]   Added C-Chain Aave V4 market ${sym} -> reserveId=${reserveId.toString()} (bps=${yieldStakeBps})`);
    return reserveId;
};

export const addAaveYieldV3Market = async (
    portfolioMain: PortfolioMain,
    aaveYieldAdapter: AaveYieldAdapter,
    mockAavePool: MockAaveV3Pool,
    token: MockToken | MockWrappedToken,
    aName: string,
    aSymbol: string,
    yieldStakeBps = 8000
): Promise<string> => {
    const sym = await token.symbol();
    const decimals = await token.decimals();
    await mockAavePool.initReserve(token.address, aName, aSymbol, decimals);

    await aaveYieldAdapter.setAaveV3Token(token.address);
    if (yieldStakeBps > 0) {
        await portfolioMain.setYieldStakeBps(Utils.fromUtf8(sym), yieldStakeBps);
    }
    const aTokenAddr = (await mockAavePool.getReserveData(token.address)).aTokenAddress;
    debugLog(`[Deploy]   Added AaveYieldAdapter V3 market ${sym} -> ${aSymbol} @ ${aTokenAddr} (bps=${yieldStakeBps})`);
    return aTokenAddr;
};


export const printTokens =  async (portfolioMainArray: PortfolioMain[], portfolioSub: PortfolioSub, portfolioBridgeSub: PortfolioBridgeSub) =>{
    console.log("*********************");
    for (const portfolioMain of portfolioMainArray) {
        const  tokenList = await portfolioMain.getTokenList()
        console.log("Token List in Portfolio", Utils.toUtf8(await portfolioMain.native()));
        console.log("Symbol, SymbolId, Decimals, address                        , auction, SrcChainSym, isVirtual, yieldStakeBps");
        for (const element of tokenList) {
            const tdet = await portfolioMain.getTokenDetails(element);
            console.log(Utils.toUtf8(tdet.symbol), Utils.toUtf8(tdet.symbolId), tdet.decimals, tdet.tokenAddress, tdet.auctionMode, Utils.toUtf8(tdet.sourceChainSymbol), tdet.isVirtual, tdet.yieldStakeBps)
        }
    }
    const tokenList = await portfolioSub.getTokenList()
    console.log("Token List in Portfolio Sub:")
    console.log("Symbol, SymbolId, Decimals, address                        , auction, SrcChainSym, isVirtual");
    for (const element of tokenList) {
        const tdet = await portfolioSub.getTokenDetails(element);
        console.log(Utils.toUtf8(tdet.symbol), Utils.toUtf8(tdet.symbolId), tdet.decimals, tdet.tokenAddress, tdet.auctionMode, Utils.toUtf8(tdet.sourceChainSymbol), tdet.isVirtual)
    }

    if (portfolioBridgeSub) {
        const  tokenList = await portfolioBridgeSub.getTokenList()
        console.log("Token List in Portfolio Bridge Sub:")
        console.log("Symbol, SymbolId, Decimals, address                        , auction, SrcChainSym, isVirtual");
        for (const element of tokenList) {
            const tdet = await portfolioBridgeSub.getTokenDetails(element);
            console.log(Utils.toUtf8(tdet.symbol), Utils.toUtf8(tdet.symbolId), tdet.decimals, tdet.tokenAddress, tdet.auctionMode, Utils.toUtf8(tdet.sourceChainSymbol), tdet.isVirtual);
        }
    }
}


// export const packQuote = (
//     nonceAndMeta: string,
//     expiry: number,
//     makerAsset: string,
//     takerAsset: string,
//     maker: string,
//     taker: string,
//     makerAmount: string,
//     takerAmount: string,
//   ): any => {
//     const rawArray = [
//       nonceAndMeta,
//       expiry,
//       makerAsset.toLowerCase(),
//       takerAsset.toLowerCase(),
//       maker.toLowerCase(),
//       taker.toLowerCase(),
//       makerAmount,
//       takerAmount,
//     ];

//     const packed = ethers.utils.solidityKeccak256(
//       [
//         "uint256",
//         "uint256",
//         "address",
//         "address",
//         "address",
//         "address",
//         "uint256",
//         "uint256",
//       ],
//       rawArray
//     );
//     const rawObject: MainnetRFQ.OrderStruct = {
//       nonceAndMeta: rawArray[0],
//       expiry: rawArray[1],
//       makerAsset: rawArray[2],
//       takerAsset: rawArray[3],
//       maker: rawArray[4],
//       taker: rawArray[5],
//       makerAmount: rawArray[6],
//       takerAmount: rawArray[7],
//     };

//     return {
//       raw: rawObject,
//       packed,
//     };
//   };

export async function debugRevert(txPromise: Promise<any>) {
  try {
    await txPromise;
    console.log("Transaction succeeded without reverting.");
  } catch (err: any) {
    const revertData = err?.data || err?.error?.data;

    if (!revertData) {
      console.log("Reverted without raw hex data:", err?.message || err);
      return;
    }

    const fullNames = await artifacts.getAllFullyQualifiedNames();

    for (const name of fullNames) {
      const artifact = await artifacts.readArtifact(name);
      const iface = new ethers.utils.Interface(artifact.abi);

      try {
        const decoded = iface.parseError(revertData);
        if (decoded) {
          console.log(`Reverted in contract: ${name}`);
          console.log(`Error Name: ${decoded.name}`);
          console.log(`Error Args:`, decoded.args);
          return decoded;
        }
      } catch {
        // Ignore ABI mismatches and continue checking other artifacts
      }
    }

    console.log("Custom error selector not found in local artifacts. Raw data:", revertData);
  }
}

export const getMakerFromMnemonic = (index: number): Wallet => {
const wallet = ethers.Wallet.fromMnemonic(
    "test test test test test test test test test test test junk",
    `m/44'/60'/0'/0/${index}`
);
return wallet;
};

export const getLatestBlockTimestamp = async (): Promise<number> => {
return (await ethers.provider.getBlock("latest")).timestamp;
};

// export const getSignature = async (wallet: Wallet, data: string): Promise<string> => {
// const { v, r, s } = ecsign(hexToBuf(data), hexToBuf(wallet._signingKey().privateKey));
// const signature = concatRSV(r, s, v);
// return signature;
// };

export const getTime = (): number => {
    return Math.floor(Date.now() / 1000);
  };

export const hexToBuf = (value: any) => {
const padToEven = (a: any) => (a.length % 2 ? `0${a}` : a);
return Buffer.from(padToEven(stripHexPrefix(value)), "hex");
};

export const concatRSV = (r: any, s: any, v: any) => {
return (
    "0x" +
    stripHexPrefix("0x" + r.toString("hex")) +
    stripHexPrefix("0x" + s.toString("hex")) +
    stripHexPrefix(v.toString(16))
);
};

export const stripHexPrefix = (str: any) => {
return str.slice(0, 2) === "0x" ? str.slice(2) : str;
  };

export const latestTime = async (): Promise<number> => {
    const currentBlockNumber = await ethers.provider.getBlockNumber();
    const currentBlock = await ethers.provider.getBlock(currentBlockNumber);
    return currentBlock.timestamp;
}


// ------------------------------------------------------------------------------------------------
// Fee treasury: FeeCollector -> BuybackVault -> AlotBurner
// Wired by deployCompletePortfolio, so PortfolioSub.feeAddress is the collector contract rather than
// the feeSafe EOA and every fixture based test routes its trading fees through the real fee path.
// A test asserting on fee balances should read portfolioContracts.feeCollector, not feeSafe, and must
// not call setFeeAddress with an EOA or it bypasses the collector entirely.
// ------------------------------------------------------------------------------------------------

/**
 * The burner belongs on the mainnet, where ALOT is the real ERC20Burnable DexalotToken. Passing a
 * MockToken here is fine for deployment and for the bridge leg, but burn() will revert because a
 * MockToken cannot burn. Use deployDexalotToken when a test needs an actual supply reduction.
 */
export const deployAlotBurner = async (alotTokenAddress: string): Promise<AlotBurner> => {
    const AlotBurner = await ethers.getContractFactory("AlotBurner");
    const alotBurner = await AlotBurner.deploy(alotTokenAddress) as AlotBurner;
    await alotBurner.deployed();
    return alotBurner;
}

export const deployBuybackVault = async (portfolioSub: PortfolioSub, burnerAddress: string,
    incentiveDistributor: string, admin?: string, burnChainId = cChain.chainListOrgId): Promise<BuybackVault> => {
    const { owner } = await getAccounts();
    const BuybackVault = await ethers.getContractFactory("BuybackVault");
    // burner and burnChainId are immutables, hence constructorArgs and the unsafeAllow flags
    const buybackVault = await upgrades.deployProxy(BuybackVault,
        [portfolioSub.address, incentiveDistributor, admin ?? owner.address], {
        kind: "transparent",
        constructorArgs: [burnerAddress, burnChainId],
        unsafeAllow: ["constructor", "state-variable-immutable"],
    }) as BuybackVault;
    await buybackVault.deployed();
    return buybackVault;
}

export const deployFeeCollector = async (portfolioSub: PortfolioSub, treasury: string, buybackVault: string,
    weeklyOpexBudget = "60000", genesis?: number, admin?: string): Promise<FeeCollector> => {
    const { owner } = await getAccounts();
    const FeeCollector = await ethers.getContractFactory("FeeCollector");
    // genesis anchors the weekly epoch grid. initialize rejects a future value, which would make
    // currentEpoch underflow, and anything a full epoch or more in the past, which would leave an
    // epoch already owed at deployment. Defaults to now so nothing is closeable immediately.
    const genesisTs = genesis ?? await latestTime();
    const feeCollector = await upgrades.deployProxy(FeeCollector,
        [portfolioSub.address, treasury, buybackVault, Utils.parseUnits(weeklyOpexBudget, 18), genesisTs,
            admin ?? owner.address],
        { kind: "transparent" }) as FeeCollector;
    await feeCollector.deployed();
    return feeCollector;
}

/**
 * Deploys the three contracts and performs every wiring step the deployment checklist requires:
 * repoints feeAddress, grants AUCTION_TRANSFER_ROLE so a token in auction cannot block the weekly
 * close, and registers both contracts as admin accounts for rates so their own trades do not pay
 * fees back into the collector.
 *
 * Takes the individual contracts rather than a PortfolioContracts bundle because deployCompletePortfolio
 * calls it before that bundle has been assembled.
 */
export const deployFeeTreasury = async (portfolioSub: PortfolioSub, portfolioSubHelper: PortfolioSubHelper,
    alotTokenAddress: string, treasury?: string, incentiveDistributor?: string,
    weeklyOpexBudget = "60000"): Promise<FeeTreasuryContracts> => {
    const { treasurySafe, other2 } = await getAccounts();

    const alotBurner = await deployAlotBurner(alotTokenAddress);
    const buybackVault = await deployBuybackVault(portfolioSub, alotBurner.address,
        incentiveDistributor ?? other2.address);
    const feeCollector = await deployFeeCollector(portfolioSub, treasury ?? treasurySafe.address,
        buybackVault.address, weeklyOpexBudget);

    await portfolioSub.setFeeAddress(feeCollector.address);
    await portfolioSub.grantRole(await portfolioSub.AUCTION_TRANSFER_ROLE(), feeCollector.address);
    await portfolioSubHelper.addAdminAccountForRates(feeCollector.address, "Fee Collector");
    await portfolioSubHelper.addAdminAccountForRates(buybackVault.address, "Buyback Vault");
    debugLog(`[Deploy] FeeTreasury wired -> FeeCollector @ ${feeCollector.address} | BuybackVault @ ${buybackVault.address} | AlotBurner @ ${alotBurner.address}`);

    return { feeCollector, buybackVault, alotBurner };
}

/**
 * Prices every symbol at the given USD value, 1e18 scale, and sets the opex draw order.
 */
export const setFeeCollectorPrices = async (feeCollector: FeeCollector, symbols: string[],
    usdPrices: string[], opexOrder?: string[]): Promise<void> => {
    await feeCollector.setPrices(symbols, usdPrices.map((p) => Utils.parseUnits(p, 18)));
    if (opexOrder) {
        await feeCollector.setOpexOrder(opexOrder);
    }
}

/**
 * Lets the buyback vault forward TradePairs order selectors, the same dispatch the OmniVaults use.
 * Only order placement and cancellation belong here. The dispatcher authorises a selector and never
 * its arguments, so whitelisting transferToken, bulkTransferTokens, withdrawToken or withdrawNative
 * would let the converter move the vault's entire balance anywhere.
 */
export const wireBuybackVaultToTradePairs = async (buybackVault: BuybackVault, tradePairs: TradePairs,
    converter: string): Promise<void> => {
    await buybackVault.grantRole(await buybackVault.CONVERTER_ROLE(), converter);
    await buybackVault.setTrustedContract(tradePairs.address, true);
    const selectors = [
        tradePairs.interface.getSighash("addNewOrder"),
        tradePairs.interface.getSighash("addOrderList"),
        tradePairs.interface.getSighash("cancelOrder"),
        tradePairs.interface.getSighash("cancelOrderList"),
    ];
    await buybackVault.setWhitelistedFunctions(selectors, selectors.map(() => tradePairs.address));
}
