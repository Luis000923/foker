import { type MessageLanguage, setMessageLanguage } from '@foker/autofoker';
import { loadConfig } from '@foker/engine';

/**
 * Applies the developer's language (`foker language`, `integrations.language`) to the user-facing messages of
 * Autofoker. Spanish when unset or unreadable, like the rest of the CLI.
 */
export async function applyUiLanguage(root: string): Promise<MessageLanguage> {
  let language: MessageLanguage = 'es';
  try {
    language = (await loadConfig(root)).config.integrations.language === 'en' ? 'en' : 'es';
  } catch {
    // No or invalid config: default language.
  }
  setMessageLanguage(language);
  return language;
}
