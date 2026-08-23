import { Router } from 'express';
import { getBotConfig, updateBotConfig, getEmbedScript, getBotAnalytics, getWorkspaceBots, createWorkspaceBot, updateBotConfigSchema } from '../controllers/bot.controller.js';
import { requireAuth, requireBotOwnership } from '../middlewares/auth.middleware.js';
import { validate } from '../middlewares/validate.middleware.js';

const router = Router();

router.get('/embed/:id', getEmbedScript);

router.get('/', requireAuth, getWorkspaceBots);

router.post('/', requireAuth, createWorkspaceBot);

router.get('/:id', requireAuth, requireBotOwnership, getBotConfig);
router.put('/:id', requireAuth, requireBotOwnership, validate(updateBotConfigSchema), updateBotConfig);
router.get('/:id/analytics', requireAuth, requireBotOwnership, getBotAnalytics);

export default router;