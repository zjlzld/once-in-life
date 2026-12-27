import { REPORT_REASONS, ReportReasonCode, submitReport } from '../../utils/interaction';

Component({
  properties: {
    visible: { type: Boolean, value: false },
    contentId: { type: String, value: '' }
  },

  data: {
    reasons: REPORT_REASONS,
    selectedReason: '' as ReportReasonCode | '',
    detailInput: '',
    confirming: false,
    submitting: false,
    errorText: ''
  },

  methods: {
    onStopPropagation() {},

    onClose() {
      if (this.data.submitting) return;
      this.setData({ visible: false, confirming: false, errorText: '' });
      this.triggerEvent('close');
    },

    onBack() {
      if (this.data.submitting) return;
      this.setData({ confirming: false, errorText: '' });
    },

    onSelectReason(e: any) {
      const code = e.currentTarget.dataset.code;
      this.setData({ selectedReason: code, errorText: '' });
    },

    onInputDetail(e: any) {
      this.setData({ detailInput: e.detail && typeof e.detail.value === 'string' ? e.detail.value : '', errorText: '' });
    },

    onNext() {
      if (this.data.submitting) return;
      if (!this.data.selectedReason) {
        this.setData({ errorText: '请先选择举报理由' });
        return;
      }
      this.setData({ confirming: true, errorText: '' });
    },

    async onConfirm() {
      if (this.data.submitting) return;
      if (!this.data.contentId || !this.data.selectedReason) {
        this.setData({ errorText: '举报信息不完整，请返回修改' });
        return;
      }
      this.setData({ submitting: true, errorText: '' });
      const res = await submitReport(
        this.data.contentId,
        this.data.selectedReason as ReportReasonCode,
        this.data.detailInput
      );
      this.setData({ submitting: false });
      if (!res.ok) {
        if (res.code === 'CONTENT_UNAVAILABLE' || res.code === 'REPORT_DUPLICATED') {
          this.triggerEvent('content-unavailable');
        }
        // 涉敏或长度拦截时返回上一步，让用户直接修改补充说明
        const backToEdit = res.code === 'SENSITIVE_DETAIL' || res.code === 'INVALID_REPORT_DETAIL';
        this.setData({ errorText: res.message, confirming: backToEdit ? false : this.data.confirming });
        return;
      }
      this.setData({ visible: false, confirming: false, selectedReason: '', detailInput: '', errorText: '' });
      this.triggerEvent('report-success');
    }
  }
});
