import Ionicons from '@expo/vector-icons/Ionicons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { Account, Transfer } from '@/types/models';
import { resolveTransactionAccountDisplay } from '@/utils/accountSelection';
import { formatTimeForDisplay } from '@/utils/date';
import { formatMoney } from '@/utils/money';

interface TransferRowItemProps {
  transfer: Transfer;
  fromAccount?: Account | null;
  toAccount?: Account | null;
  perspectiveAccountId?: string;
  catalog?: readonly CurrencyConfig[];
  subtitle?: string;
  onPress: () => void;
}

export function TransferRowItem({
  transfer,
  fromAccount,
  toAccount,
  perspectiveAccountId,
  catalog,
  subtitle,
  onPress,
}: TransferRowItemProps) {
  const theme = useTheme();
  const isRepayment = transfer.kind === 'credit_card_repayment';

  const fromDisplay = resolveTransactionAccountDisplay(transfer.fromAccountId, fromAccount);
  const toDisplay = resolveTransactionAccountDisplay(transfer.toAccountId, toAccount);

  let title = `${fromDisplay.displayName} → ${toDisplay.displayName}`;
  if (perspectiveAccountId) {
    if (transfer.fromAccountId === perspectiveAccountId) {
      title = isRepayment
        ? `Repaid ${toDisplay.displayName}`
        : `To ${toDisplay.displayName}`;
    } else if (transfer.toAccountId === perspectiveAccountId) {
      title = isRepayment
        ? `Repayment from ${fromDisplay.displayName}`
        : `From ${fromDisplay.displayName}`;
    }
  }

  const kindLabel = isRepayment ? 'Card Repayment' : 'Transfer';
  const baseSubtitle = subtitle ?? formatTimeForDisplay(transfer.createdAt);
  const subtitleParts = [kindLabel];
  if (baseSubtitle) subtitleParts.push(baseSubtitle);
  if (transfer.note?.trim()) subtitleParts.push(transfer.note.trim());
  const subtitleText = subtitleParts.join(' · ');

  const iconBg = isRepayment ? theme.warningSoft : theme.primarySoft;
  const iconColor = isRepayment ? theme.warning : theme.primary;
  const iconName = isRepayment ? 'card-outline' : 'swap-horizontal-outline';

  const isOutgoingPerspective =
    Boolean(perspectiveAccountId) && transfer.fromAccountId === perspectiveAccountId;
  const isIncomingPerspective =
    Boolean(perspectiveAccountId) && transfer.toAccountId === perspectiveAccountId;

  const amountPrefix = isOutgoingPerspective
    ? '−'
    : isIncomingPerspective && !isRepayment
      ? '+'
      : '';

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: theme.surface, borderColor: theme.border },
        pressed && styles.pressed,
      ]}>
      <View style={[styles.iconCircle, { backgroundColor: iconBg }]}>
        <Ionicons name={iconName} size={20} color={iconColor} />
      </View>

      <View style={styles.center}>
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.subtitle, { color: theme.textMuted }]} numberOfLines={1}>
          {subtitleText}
        </Text>
      </View>

      <View style={styles.amountWrap}>
        <Text style={[styles.amount, { color: theme.text }]} numberOfLines={1}>
          {amountPrefix}
          {formatMoney(transfer.amountMinor, transfer.currencyCode, { catalog })}
        </Text>
        <Text style={[styles.kindBadge, { color: iconColor }]}>
          {isRepayment ? 'Repay' : 'Transfer'}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three - 4,
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.two + 3,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  iconCircle: {
    width: 42,
    height: 42,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  center: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  subtitle: {
    fontSize: 12,
  },
  amountWrap: {
    alignItems: 'flex-end',
    gap: 1,
  },
  amount: {
    fontSize: 15,
    fontWeight: '700',
  },
  kindBadge: {
    fontSize: 10,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.8,
  },
});
