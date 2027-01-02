import { createRouter, createWebHistory } from "vue-router";
import Home from "../views/Home.vue";
import Overview from "../views/Overview.vue";
import Trading from "../views/Trading.vue";
import TradingDesk from "../views/TradingDesk.vue";
import TradingStocks from "../views/TradingStocks.vue";
import TradingStock from "../views/TradingStock.vue";
import TradingPositions from "../views/TradingPositions.vue";
import TradingCrypto from "../views/TradingCrypto.vue";
import TradingMemecoin from "../views/TradingMemecoin.vue";
import TradingMemeStrategies from "../views/TradingMemeStrategies.vue";
import TradingMemeStrategy from "../views/TradingMemeStrategy.vue";
import TradingMemeCopy from "../views/TradingMemeCopy.vue";
import TradingMemeCopyWallet from "../views/TradingMemeCopyWallet.vue";
import TradingCopier from "../views/TradingCopier.vue";
import TradingCopierTrade from "../views/TradingCopierTrade.vue";
import TradingCopierAdd from "../views/TradingCopierAdd.vue";
import TradingCopierChannel from "../views/TradingCopierChannel.vue";
import Health from "../views/Health.vue";
import Settings from "../views/Settings.vue";
import Context from "../views/Context.vue";
import Tasks from "../views/Tasks.vue";
import Integrations from "../views/Integrations.vue";
import Agents from "../views/Agents.vue";
import Memory from "../views/Memory.vue";
import Roadmaps from "../views/Roadmaps.vue";
import Roadmap from "../views/Roadmap.vue";
import Jobs from "../views/Jobs.vue";
import Job from "../views/Job.vue";
import JobRun from "../views/JobRun.vue";
import { buildRoutes } from "../navigation";
import { currentAuthStatus } from "../auth";
import { loadHomeNodeConfig } from "../homeNode";
import { shellGuard } from "../shellMode";

// Paths, sidebar mapping and redirects live in navigation.ts.
export const router = createRouter({
  history: createWebHistory(),
  routes: buildRoutes({
    home: Home, overview: Overview, agents: Agents, integrations: Integrations, health: Health,
    memory: Memory, roadmaps: Roadmaps, roadmap: Roadmap, jobs: Jobs, job: Job, jobrun: JobRun, trading: Trading, desk: TradingDesk, stocks: TradingStocks, stock: TradingStock, positions: TradingPositions, crypto: TradingCrypto, memecoin: TradingMemecoin,
    memestrategies: TradingMemeStrategies, memestrategy: TradingMemeStrategy,
    memecopy: TradingMemeCopy, memecopywallet: TradingMemeCopyWallet,
    copier: TradingCopier, copiertrade: TradingCopierTrade, copieradd: TradingCopierAdd, copierchannel: TradingCopierChannel, tasks: Tasks, context: Context, settings: Settings,
  }),
});

// No app page, deep link or reload lands past the setup and sign-in screen.
router.beforeEach(shellGuard(async () => ({
  configured: (await loadHomeNodeConfig()).configured,
  authenticated: (await currentAuthStatus()).authenticated,
})));
