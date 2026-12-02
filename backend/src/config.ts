import dotenv from 'dotenv'
import path from 'path'

dotenv.config({ path: path.resolve(__dirname, '../../.env') })

export const config = {
  simpleforms: {
    apiKey: process.env.SIMPLEFORMS_API_KEY || '',
    apiBase: process.env.SIMPLEFORMS_API_BASE || 'https://api.simpleforms.ru',
    apiVersion: process.env.SIMPLEFORMS_API_VERSION || '1.0',
    timezoneOffset: process.env.TIMEZONE_OFFSET || '+05:00',
    // Сколько ждать формирования отчёта SimpleForms по заказу (большие проекты — несколько минут)
    reportTimeoutMs: parseInt(process.env.SF_REPORT_TIMEOUT_MS || '600000', 10),
  },
  binatel: {
    apiKey: process.env.BINATEL_API_KEY || '',
    apiBase: process.env.BINATEL_API_BASE || '',
  },
  // Окно (мин) после конца звонка, в которое должна прийти анкета, чтобы считать звонок её звонком
  // при сопоставлении по телефону (без SessionID). Подобрано по данным: верные пары — до ~8 мин.
  matchWindowMin: parseInt(process.env.MATCH_WINDOW_MIN || '15', 10),
  port: parseInt(process.env.PORT || '3000', 10),
}
