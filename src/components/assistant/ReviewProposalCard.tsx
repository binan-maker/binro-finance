import Ionicons from '@expo/vector-icons/Ionicons';
import type { ComponentProps } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { AppButton, AppCard } from '@/components/common';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  OPERATION_LABELS,
  type ReviewItemDraft,
  type ReviewValidationResult,
} from '@/services/assistant/moneyAssistantReview';
import type {
  Account,
  Category,
  DateFormatPreference,
  PaymentMethodRecord,
  SavingsPot,
} from '@/types/models';
import { formatDateForDisplay, isValidISODate } from '@/utils/date';

interface ReviewProposalCardProps {
  draft: ReviewItemDraft;
  validation: ReviewValidationResult;
  index: number;
  dateFormat: DateFormatPreference;
  accountMap: ReadonlyMap<string, Account>;
  categoryMap: ReadonlyMap<string, Category>;
  paymentMethodMap: ReadonlyMap<string, PaymentMethodRecord>;
  potMap: ReadonlyMap<string, SavingsPot>;
  disabled?: boolean;
  onToggleIncluded: (draftId: string) => void;
  onEdit: (draftId: string) => void;
}

function getOperationIcon(
  operation: ReviewItemDraft['operation'],
): ComponentProps<typeof Ionicons>['name'] {
  switch (operation) {
    case 'expense':
      return 'arrow-up-circle-outline';
    case 'income':
      return 'arrow-down-circle-outline';
    case 'transfer':
      return 'swap-horizontal-outline';
    case 'credit_card_repayment':
      return 'card-outline';
    case 'pot_allocation':
    case 'pot_release':
      return 'wallet-outline';
    default:
      return 'alert-circle-outline';
  }
}

export function ReviewProposalCard({
  draft,
  validation,
  index,
  dateFormat,
  accountMap,
  categoryMap,
  paymentMethodMap,
  potMap,
  disabled = false,
  onToggleIncluded,
  onEdit,
}: ReviewProposalCardProps) {
  const theme = useTheme();

  const isSaved = draft.saveStatus === 'saved';
  const isSaving = draft.saveStatus === 'saving';
  const isFailed = draft.saveStatus === 'failed';
  const operationLabel = draft.operation
    ? OPERATION_LABELS[draft.operation]
    : `Unsupported (${draft.rawOperation})`;

  let statusLabel = 'Ready';
  let statusBg: string = theme.incomeSoft;
  let statusColor: string = theme.income;

  if (isSaved) {
    statusLabel = 'Saved';
    statusBg = theme.incomeSoft;
    statusColor = theme.income;
  } else if (isSaving) {
    statusLabel = 'Saving...';
    statusBg = theme.primarySoft;
    statusColor = theme.primary;
  } else if (isFailed) {
    statusLabel = 'Save failed';
    statusBg = theme.dangerSoft;
    statusColor = theme.danger;
  } else if (validation.status === 'invalid') {
    statusLabel = 'Invalid';
    statusBg = theme.dangerSoft;
    statusColor = theme.danger;
  } else if (validation.status === 'needs_clarification') {
    statusLabel = 'Needs clarification';
    statusBg = theme.warningSoft;
    statusColor = theme.warning;
  }

  const formattedDate =
    draft.date && isValidISODate(draft.date)
      ? formatDateForDisplay(draft.date, dateFormat)
      : 'Not specified';

  const sourceAcc = draft.sourceAccountId ? accountMap.get(draft.sourceAccountId) : undefined;
  const destAcc = draft.destinationAccountId ? accountMap.get(draft.destinationAccountId) : undefined;
  const category = draft.categoryId ? categoryMap.get(draft.categoryId) : undefined;
  const paymentMethod = draft.paymentMethodId
    ? paymentMethodMap.get(draft.paymentMethodId)
    : undefined;
  const pot = draft.savingsPotId ? potMap.get(draft.savingsPotId) : undefined;

  const displayAmount = draft.amountText
    ? `${draft.currencyCode || 'Currency ?'} ${draft.amountText}`
    : 'Not specified';

  const rows: { label: string; value: string; missing?: boolean }[] = [
    {
      label: 'Amount',
      value: displayAmount,
      missing: !draft.amountText || !draft.currencyCode,
    },
    { label: 'Currency', value: draft.currencyCode || 'Not specified', missing: !draft.currencyCode },
  ];

  if (draft.operation === 'expense') {
    rows.push(
      { label: 'Title', value: draft.title || 'Not specified', missing: !draft.title.trim() },
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Category',
        value:
          category?.name ??
          (draft.unresolvedCategoryName
            ? `Unmatched: ${draft.unresolvedCategoryName}`
            : 'Select category'),
        missing: !category,
      },
      {
        label: 'Source account',
        value: sourceAcc ? `${sourceAcc.name} (${sourceAcc.currencyCode})` : 'Select account',
        missing: !sourceAcc,
      },
      {
        label: 'Payment method',
        value: paymentMethod?.name ?? 'Select payment method',
        missing: !paymentMethod,
      },
    );
    if (pot) {
      rows.push({ label: 'Savings pot', value: `${pot.name} (${pot.currencyCode})` });
    }
    if (draft.note.trim()) {
      rows.push({ label: 'Note', value: draft.note.trim() });
    }
  } else if (draft.operation === 'income') {
    rows.push(
      { label: 'Title', value: draft.title || 'Not specified', missing: !draft.title.trim() },
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Category',
        value:
          category?.name ??
          (draft.unresolvedCategoryName
            ? `Unmatched: ${draft.unresolvedCategoryName}`
            : 'Select category'),
        missing: !category,
      },
      {
        label: 'Destination account',
        value: destAcc ? `${destAcc.name} (${destAcc.currencyCode})` : 'Select account',
        missing: !destAcc,
      },
      {
        label: 'Payment method',
        value: paymentMethod?.name ?? 'Select payment method',
        missing: !paymentMethod,
      },
    );
    if (draft.note.trim()) {
      rows.push({ label: 'Note', value: draft.note.trim() });
    }
  } else if (draft.operation === 'transfer') {
    rows.push(
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Source account',
        value: sourceAcc ? `${sourceAcc.name} (${sourceAcc.currencyCode})` : 'Select account',
        missing: !sourceAcc,
      },
      {
        label: 'Destination account',
        value: destAcc ? `${destAcc.name} (${destAcc.currencyCode})` : 'Select account',
        missing: !destAcc,
      },
    );
  } else if (draft.operation === 'credit_card_repayment') {
    rows.push(
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Paying account',
        value: sourceAcc ? `${sourceAcc.name} (${sourceAcc.currencyCode})` : 'Select account',
        missing: !sourceAcc,
      },
      {
        label: 'Credit card',
        value: destAcc ? `${destAcc.name} (${destAcc.currencyCode})` : 'Select credit card',
        missing: !destAcc,
      },
    );
  } else if (draft.operation === 'pot_allocation') {
    rows.push(
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Source account',
        value: sourceAcc ? `${sourceAcc.name} (${sourceAcc.currencyCode})` : 'Select account',
        missing: !sourceAcc,
      },
      {
        label: 'Savings pot',
        value: pot ? `${pot.name} (${pot.currencyCode})` : 'Select savings pot',
        missing: !pot,
      },
    );
  } else if (draft.operation === 'pot_release') {
    rows.push(
      { label: 'Date', value: formattedDate, missing: !draft.date },
      {
        label: 'Savings pot',
        value: pot ? `${pot.name} (${pot.currencyCode})` : 'Select savings pot',
        missing: !pot,
      },
      {
        label: 'Destination account',
        value: destAcc ? `${destAcc.name} (${destAcc.currencyCode})` : 'Select account',
        missing: !destAcc,
      },
    );
  } else {
    rows.push({ label: 'Date', value: formattedDate, missing: !draft.date });
  }

  return (
    <AppCard
      style={[
        styles.card,
        !draft.included && !isSaved && styles.excludedCard,
      ]}>
      <View style={styles.topRow}>
        <Pressable
          onPress={() => onToggleIncluded(draft.draftId)}
          disabled={disabled || isSaved || !draft.operation}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: draft.included || isSaved }}
          accessibilityLabel={`Include item ${index + 1} (${operationLabel})`}
          style={styles.checkboxHit}>
          <Ionicons
            name={
              isSaved || draft.included
                ? 'checkbox'
                : 'square-outline'
            }
            size={22}
            color={
              isSaved
                ? theme.income
                : !draft.operation
                  ? theme.textMuted
                  : draft.included
                    ? theme.primary
                    : theme.textMuted
            }
          />
        </Pressable>

        <View style={styles.titleCol}>
          <View style={styles.opRow}>
            <Ionicons
              name={getOperationIcon(draft.operation)}
              size={18}
              color={theme.text}
            />
            <Text style={[styles.opTitle, { color: theme.text }]} numberOfLines={1}>
              {operationLabel}
            </Text>
          </View>
          <Text style={[styles.indexText, { color: theme.textSecondary }]}>
            Item {index + 1}
          </Text>
        </View>

        <View style={[styles.statusBadge, { backgroundColor: statusBg }]}>
          <Text style={[styles.statusText, { color: statusColor }]}>{statusLabel}</Text>
        </View>
      </View>

      <View style={[styles.divider, { backgroundColor: theme.border }]} />

      <View style={styles.fieldsList}>
        {rows.map((row) => (
          <View key={row.label} style={styles.fieldRow}>
            <Text style={[styles.fieldLabel, { color: theme.textSecondary }]}>
              {row.label}
            </Text>
            <Text
              style={[
                styles.fieldValue,
                { color: row.missing ? theme.warning : theme.text },
              ]}
              numberOfLines={2}>
              {row.value}
            </Text>
          </View>
        ))}
      </View>

      {draft.ambiguityReason && !isSaved ? (
        <View
          style={[
            styles.noticeBox,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}>
          <Text style={[styles.noticeText, { color: theme.textSecondary }]}>
            {draft.ambiguityReason}
          </Text>
        </View>
      ) : null}

      {!isSaved && (validation.issues.length > 0 || draft.saveError) ? (
        <View
          style={[
            styles.noticeBox,
            {
              backgroundColor:
                isFailed || validation.status === 'invalid'
                  ? theme.dangerSoft
                  : theme.warningSoft,
              borderColor:
                isFailed || validation.status === 'invalid'
                  ? theme.danger
                  : theme.warning,
            },
          ]}>
          {draft.saveError ? (
            <Text
              style={[
                styles.noticeText,
                { color: theme.danger, fontWeight: '600' },
              ]}>
              {draft.saveError}
            </Text>
          ) : null}
          {validation.issues.map((issue) => (
            <Text
              key={issue}
              style={[
                styles.noticeText,
                {
                  color:
                    validation.status === 'invalid' ? theme.danger : theme.warning,
                },
              ]}>
              • {issue}
            </Text>
          ))}
        </View>
      ) : null}

      {!isSaved && draft.operation ? (
        <View style={styles.cardFooter}>
          <AppButton
            label={validation.status === 'parsed' ? 'Edit Details' : 'Review & Fix'}
            variant={validation.status === 'parsed' ? 'outline' : 'secondary'}
            size="sm"
            disabled={disabled || isSaving}
            onPress={() => onEdit(draft.draftId)}
            fullWidth
          />
        </View>
      ) : null}
    </AppCard>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: Spacing.two,
  },
  excludedCard: {
    opacity: 0.65,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  checkboxHit: {
    padding: 2,
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  opRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  opTitle: {
    fontSize: 15,
    fontWeight: '700',
    flexShrink: 1,
  },
  indexText: {
    fontSize: 12,
    fontWeight: '500',
  },
  statusBadge: {
    paddingHorizontal: Spacing.two,
    paddingVertical: 4,
    borderRadius: Radius.full,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '700',
  },
  divider: {
    height: 1,
  },
  fieldsList: {
    gap: Spacing.one + 2,
  },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: Spacing.three,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 0,
  },
  fieldValue: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'right',
    flex: 1,
  },
  noticeBox: {
    borderRadius: Radius.sm,
    borderWidth: 1,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: Spacing.two,
    gap: 4,
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 17,
  },
  cardFooter: {
    paddingTop: Spacing.one,
  },
});
