/** The mobile server has no Discord voice transport or bot control routes. */
export class DiscordBotService {
  shouldAutoStart() { return false; }
  isConnectedToVoice() { return false; }
  async dispose() {}
}

export function registerDiscordBotRoutes() {}
