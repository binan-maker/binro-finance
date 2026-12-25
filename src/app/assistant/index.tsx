import Ionicons from '@expo/vector-icons/Ionicons';
import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppInput,
  AppScreen,
} from '@/components/common';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  fetchOwnFeatureInterestSurvey,
  getPricingSurveyOptionLabel,
  MAX_SURVEY_FEEDBACK_LENGTH,
  PRICING_SURVEY_OPTIONS,
  submitFeatureInterestSurvey,
  type FeatureInterestSurveyRecord,
  type PricingSurveyOptionId,
} from '@/services/assistant/featureInterestSurveyService';
import { isSupabaseConfigured } from '@/services/supabase/config';
import { useAppStore } from '@/store/app-store';

function getPlatformName(): 'android' | 'ios' | 'web' {
  if (Platform.OS === 'android') return 'android';
  if (Platform.OS === 'ios') return 'ios';
  return 'web';
}

export default function MoneyAssistantScreen() {
  const theme = useTheme();
  const router = useRouter();
  const authUser = useAppStore((s) => s.authUser);
  const backendConfigured = isSupabaseConfigured();

  const [selectedPrice, setSelectedPrice] = useState<PricingSurveyOptionId | null>(null);
  const [feedback, setFeedback] = useState('');
  const [savedSurvey, setSavedSurvey] = useState<FeatureInterestSurveyRecord | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const submittingRef = useRef(false);

  useEffect(() => {
    let active = true;
    if (!authUser || !backendConfigured) {
      return () => {
        active = false;
      };
    }

    void fetchOwnFeatureInterestSurvey().then((result) => {
      if (!active) return;
      if (result.ok && result.data) {
        setSavedSurvey(result.data);
        setSelectedPrice(result.data.priceOption);
        setFeedback(result.data.feedback);
        setIsEditing(false);
      }
    });

    return () => {
      active = false;
    };
  }, [authUser, backendConfigured]);

  const handleClose = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)');
    }
  };

  const handleGoToManual = () => {
    router.replace('/transactions/add');
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    setSubmitError(null);

    if (!authUser) {
      router.push('/account');
      return;
    }

    if (!selectedPrice) {
      setSubmitError('Please choose one of the pricing options.');
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const appVersion = Constants.expoConfig?.version ?? '1.0.0';
      const result = await submitFeatureInterestSurvey({
        priceOption: selectedPrice,
        feedback,
        interested: true,
        platform: getPlatformName(),
        appVersion,
      });

      if (!result.ok) {
        setSubmitError(result.message);
        return;
      }

      setSavedSurvey(result.data);
      setSelectedPrice(result.data.priceOption);
      setFeedback(result.data.feedback);
      setIsEditing(false);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const showConfirmation = Boolean(savedSurvey) && !isEditing;

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      keyboardAvoiding
      contentStyle={styles.scrollContent}>
      <AppHeader title="AI Money Assistant" showBack onBackPress={handleClose} />

      <View style={styles.heroSection}>
        <View style={styles.heroTopRow}>
          <View style={[styles.iconTile, { backgroundColor: theme.primarySoft }]}>
            <Ionicons name="sparkles-outline" size={20} color={theme.primary} />
          </View>
          <View
            style={[
              styles.statusPill,
              { backgroundColor: theme.primarySoft, borderColor: theme.primarySoft },
            ]}>
            <Text style={[styles.statusText, { color: theme.primary }]}>Coming Soon</Text>
          </View>
        </View>

        <Text style={[styles.headline, { color: theme.text }]}>
          Your money. Your words.
        </Text>
        <Text style={[styles.description, { color: theme.textSecondary }]}>
          Describe your spending naturally. BinRo will help turn your everyday money descriptions into organised transactions.
        </Text>
      </View>

      <AppCard style={styles.surveyCard}>
        {showConfirmation && savedSurvey ? (
          <View style={styles.confirmationBlock}>
            <View style={[styles.confirmationIcon, { backgroundColor: theme.incomeSoft }]}>
              <Ionicons name="checkmark" size={22} color={theme.income} />
            </View>
            <Text style={[styles.confirmationTitle, { color: theme.text }]}>
              Thank you for your feedback
            </Text>
            <Text style={[styles.confirmationBody, { color: theme.textSecondary }]}>
              Your preference ({getPricingSurveyOptionLabel(savedSurvey.priceOption)}) has been saved. We&apos;ll use it to shape AI Money Assistant when it launches.
            </Text>
            {savedSurvey.feedback ? (
              <View
                style={[
                  styles.savedFeedbackBox,
                  { backgroundColor: theme.background, borderColor: theme.border },
                ]}>
                <Text style={[styles.savedFeedbackText, { color: theme.textSecondary }]}>
                  &ldquo;{savedSurvey.feedback}&rdquo;
                </Text>
              </View>
            ) : null}
            <AppButton
              label="Change response"
              variant="outline"
              size="sm"
              onPress={() => {
                setSelectedPrice(savedSurvey.priceOption);
                setFeedback(savedSurvey.feedback);
                setSubmitError(null);
                setIsEditing(true);
              }}
              style={styles.changeButton}
            />
          </View>
        ) : (
          <View style={styles.surveyContent}>
            <View style={styles.surveyHeader}>
              <Text style={[styles.surveyHeading, { color: theme.text }]}>
                How much would you pay for this feature?
              </Text>
              <Text style={[styles.surveySupporting, { color: theme.textSecondary }]}>
                Choose the price that feels right to you.
              </Text>
            </View>

            <View
              style={styles.optionsList}
              accessibilityRole="radiogroup"
              accessibilityLabel="Pricing preference options">
              {PRICING_SURVEY_OPTIONS.map((option) => {
                const isSelected = selectedPrice === option.id;
                return (
                  <Pressable
                    key={option.id}
                    onPress={() => {
                      setSelectedPrice(option.id);
                      if (submitError) setSubmitError(null);
                    }}
                    disabled={submitting}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected, disabled: submitting }}
                    style={({ pressed }) => [
                      styles.optionRow,
                      {
                        backgroundColor: isSelected ? theme.primarySoft : theme.background,
                        borderColor: isSelected ? theme.primary : theme.border,
                      },
                      pressed && styles.pressed,
                    ]}>
                    <View
                      style={[
                        styles.radioOuter,
                        { borderColor: isSelected ? theme.primary : theme.textMuted },
                      ]}>
                      {isSelected ? (
                        <View
                          style={[styles.radioInner, { backgroundColor: theme.primary }]}
                        />
                      ) : null}
                    </View>
                    <Text
                      style={[
                        styles.optionLabel,
                        {
                          color: isSelected ? theme.primary : theme.text,
                          fontWeight: isSelected ? '700' : '500',
                        },
                      ]}>
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <AppInput
              placeholder="What would you like this feature to do?"
              value={feedback}
              onChangeText={(text) => {
                setFeedback(text);
                if (submitError) setSubmitError(null);
              }}
              multiline
              maxLength={MAX_SURVEY_FEEDBACK_LENGTH}
              editable={!submitting}
              accessibilityLabel="Optional feedback"
              helperText={
                feedback.length > 0
                  ? `${feedback.length}/${MAX_SURVEY_FEEDBACK_LENGTH}`
                  : undefined
              }
            />

            {submitError ? (
              <Text style={[styles.errorText, { color: theme.danger }]} accessibilityRole="alert">
                {submitError}
              </Text>
            ) : null}

            {!authUser ? (
              <View style={styles.authNoticeStack}>
                <Text style={[styles.authNoticeText, { color: theme.textSecondary }]}>
                  Sign in to share your preference so we don&apos;t count duplicates.
                </Text>
                <AppButton
                  label="Sign in to submit"
                  size="lg"
                  onPress={() => router.push('/account')}
                  fullWidth
                />
              </View>
            ) : (
              <View style={styles.actionStack}>
                <AppButton
                  label={savedSurvey ? 'Update My Response' : "I'd love to use this!"}
                  size="lg"
                  icon={
                    <Ionicons
                      name="thumbs-up-outline"
                      size={18}
                      color={theme.primaryText}
                    />
                  }
                  onPress={() => void handleSubmit()}
                  loading={submitting}
                  disabled={!selectedPrice}
                  fullWidth
                />
                {savedSurvey && isEditing ? (
                  <AppButton
                    label="Cancel"
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      setSelectedPrice(savedSurvey.priceOption);
                      setFeedback(savedSurvey.feedback);
                      setSubmitError(null);
                      setIsEditing(false);
                    }}
                    disabled={submitting}
                    fullWidth
                  />
                ) : null}
              </View>
            )}
          </View>
        )}
      </AppCard>

      <AppButton
        label="Use Manual Entry"
        variant="ghost"
        size="md"
        onPress={handleGoToManual}
        fullWidth
      />
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    paddingBottom: Spacing.five,
  },
  heroSection: {
    paddingHorizontal: Spacing.one,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.one,
    gap: Spacing.two + 4,
  },
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
  },
  iconTile: {
    width: 40,
    height: 40,
    borderRadius: Radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusPill: {
    paddingHorizontal: Spacing.two + 4,
    paddingVertical: Spacing.one + 1,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  statusText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  headline: {
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '700',
    letterSpacing: -0.4,
  },
  description: {
    fontSize: 15,
    lineHeight: 22,
  },
  surveyCard: {
    padding: Spacing.three + 2,
  },
  surveyContent: {
    gap: Spacing.three,
  },
  surveyHeader: {
    gap: Spacing.one,
  },
  surveyHeading: {
    fontSize: 17,
    lineHeight: 23,
    fontWeight: '700',
  },
  surveySupporting: {
    fontSize: 14,
    lineHeight: 20,
  },
  optionsList: {
    gap: Spacing.two,
  },
  optionRow: {
    minHeight: 48,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two + 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 4,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: Radius.full,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: Radius.full,
  },
  optionLabel: {
    fontSize: 15,
    lineHeight: 20,
  },
  pressed: {
    opacity: 0.78,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  authNoticeStack: {
    gap: Spacing.two,
  },
  authNoticeText: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
  },
  actionStack: {
    gap: Spacing.one + 2,
  },
  confirmationBlock: {
    alignItems: 'center',
    paddingVertical: Spacing.two,
    gap: Spacing.two + 2,
  },
  confirmationIcon: {
    width: 44,
    height: 44,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmationTitle: {
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
  },
  confirmationBody: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  savedFeedbackBox: {
    width: '100%',
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two + 2,
  },
  savedFeedbackText: {
    fontSize: 13,
    lineHeight: 19,
    fontStyle: 'italic',
  },
  changeButton: {
    marginTop: Spacing.one,
  },
});
