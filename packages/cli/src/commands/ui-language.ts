import { type MessageLanguage, setMessageLanguage } from '@foker/autofoker';
import { interactionLanguage, loadConfig, personalLanguage } from '@foker/engine';

/**
 * Applies the developer's language (`foker language`: their own choice, then `integrations.language`) to the user-facing messages of
 * Autofoker. Spanish when unset or unreadable, like the rest of the CLI.
 */
export async function applyUiLanguage(root: string): Promise<MessageLanguage> {
  let language: MessageLanguage;
  try {
    language = (await interactionLanguage(root, (await loadConfig(root)).config)) ?? 'es';
  } catch {
    // No or invalid config: the choice of the person, or the default language.
    language = (await personalLanguage(root)) ?? 'es';
  }
  setMessageLanguage(language);
  return language;
}
