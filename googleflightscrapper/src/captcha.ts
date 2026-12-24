/**
 * Hook appelé lorsqu'un CAPTCHA Google (`/sorry`) bloque Google Flights.
 *
 * Remplissez `solveCaptcha` pour envoyer une notification sur votre téléphone
 * (ntfy, Pushover, Telegram, webhook…) contenant le lien noVNC afin de résoudre
 * le CAPTCHA à la main.
 */

export type CaptchaAlert = {
  /** Lien public noVNC (valable `expiresIn` secondes), ou `null` si le bureau n'a pas pu être ouvert. */
  desktopUrl: string | null;
  /** Durée de validité du lien noVNC en secondes, ou `null` si indisponible. */
  expiresIn: number | null;
  /** Vrai si le challenge est affiché dans l'onglet du navigateur. */
  visibleInPage: boolean;
  /** Message décrivant le blocage Google. */
  message: string;
};

/**
 * À remplir pour notifier votre téléphone lorsqu'un CAPTCHA apparaît.
 * Le lien noVNC pour ouvrir le navigateur se trouve dans `alert.desktopUrl`.
 */
export async function solveCaptcha(alert: CaptchaAlert): Promise<void> {
  // TODO : envoyer une notification sur votre téléphone avec `alert.desktopUrl`.
  void alert;
}
