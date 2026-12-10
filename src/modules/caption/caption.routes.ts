import { Router } from 'express'
import { requireAuth } from '../../middleware/auth.middleware'
import { captionController } from './caption.controller'

const router = Router()

router.use(requireAuth)
router.post('/transcribe', ...captionController.transcribe)
router.post('/translate', captionController.translate)
router.post('/render', ...captionController.render)
router.get('/styles', captionController.listStyles)
router.post('/styles', captionController.createStyle)
router.delete('/styles/:id', captionController.deleteStyle)

export const captionRoutes = router
