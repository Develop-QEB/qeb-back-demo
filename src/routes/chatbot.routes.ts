import { Router } from 'express';
import { chatbotController } from '../controllers/chatbot.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { leerPrefill } from '../mcp/prefill';
import type { AuthRequest } from '../types';

const router = Router();

router.use(authMiddleware);

router.post('/', chatbotController.chat.bind(chatbotController));
router.get('/logs', chatbotController.getLogs.bind(chatbotController));
// Retomar conversaciones: las del usuario en sesión.
router.get('/conversaciones', chatbotController.misConversaciones.bind(chatbotController));
router.get('/conversaciones/:id', chatbotController.conversacion.bind(chatbotController));

// Prellenado preparado desde el conector externo (/mcp): el front lo pide al abrir el
// enlace ?prefill=<id>. Solo lo recibe el usuario que lo preparó (src/mcp/prefill.ts).
router.get('/prefill/:id', async (req: AuthRequest, res) => {
  try {
    const datos = await leerPrefill(String(req.params.id || ''), req.user?.userId || 0);
    if (!datos) {
      res.status(404).json({ success: false, error: 'Este enlace ya caducó o no es de tu usuario. Pide uno nuevo.' });
      return;
    }
    res.json({ success: true, data: datos });
  } catch (e) {
    console.error('[MCP] error al leer prellenado:', (e as Error).message);
    res.status(500).json({ success: false, error: 'No se pudo abrir el prellenado' });
  }
});

export default router;
