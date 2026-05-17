import t from '~/i18n';

export default function formatTimeUntil(targetTimestampMs: number): string {
	const diffMs = Math.max(0, targetTimestampMs - Date.now());
	const diffSeconds = Math.ceil(diffMs / 1000);
	if (diffSeconds < 60) return t('time.inSeconds', { count: diffSeconds });
	const diffMinutes = Math.ceil(diffSeconds / 60);
	if (diffMinutes < 60) return t('time.inMinutes', { count: diffMinutes });
	const diffHours = Math.ceil(diffMinutes / 60);
	return t('time.inHours', { count: diffHours });
}
