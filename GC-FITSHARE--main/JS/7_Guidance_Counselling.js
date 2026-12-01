/**
 * Guidance Counselling Scheduling Module
 * Handles appointment booking for users and management for admins 
 */  

let supabase;
let currentUser = null;
let currentUserProfile = null;
let isAdmin = false;
let currentMonth = new Date();
let selectedDate = null;
let selectedTime = null;
let unavailableDatesSet = new Set();
let unavailableDatesLoadFailed = true;
let bookedSlotsForDate = new Set();
let bookedSlotsLoadFailed = false;
let slotAvailabilityRequestId = 0;
const auxiliaryDatePickerMonths = new Map();
let adminBookingsCache = [];
let isRecordingWalkIn = false;
const cancellationRequestsInFlight = new Set();

// Time slots available
const TIME_SLOTS = [
    '09:00', '10:00', '11:00', '13:00', '14:00', '15:00', '16:00'
];

// Student cancellation policy (see Terms of Agreement)
const MAX_STUDENT_CANCELLATIONS = 2;
const MIN_CANCELLATION_NOTICE_HOURS = 4;
const CANCELLATION_POLICY_WARNINGS = {
    maximum: {
        title: 'Maximum Cancellation Limit Reached',
        message: 'You have reached the maximum number of allowed appointment cancellations. You can no longer cancel another scheduled appointment.'
    },
    notice: {
        title: 'Cancellation Not Allowed',
        message: 'You cannot cancel this scheduled appointment because it is less than 4 hours before your scheduled meeting.'
    }
};
// A student may only be declined twice — after that they must contact the office.
const MAX_STUDENT_REJECTIONS = 2;

// Initialize the module
async function initGuidanceCounselling() {
    try {
        supabase = getSupabaseClient();
        currentUser = await checkUserAuthentication();
        
        if (!currentUser) {
            window.location.href = '/HTML/1_LogIn_Page.html';
            return;
        }

        if (await redirectIncompleteProfileSetup(currentUser)) return;

        // Check if user is admin
        isAdmin = await checkAdminStatus();

        // Load profile for display names in notifications
        try {
            const { data: profile } = await supabase
                .from('users')
                .select('full_name, username, email')
                .eq('id', currentUser.id)
                .maybeSingle();
            currentUserProfile = profile || null;
        } catch (_) { /* profile optional */ }

        // Setup event listeners
        setupEventListeners();

        // Prevent picking past dates
        const today = getManilaDateString();
        const todayParts = getManilaDateParts();
        currentMonth = new Date(todayParts.year, todayParts.month - 1, 1, 12);
        const unavailableDateInput = document.getElementById('unavailableDate');
        const unavailableTimeDateInput = document.getElementById('unavailableTimeDate');
        if (unavailableDateInput) unavailableDateInput.min = today;
        if (unavailableTimeDateInput) unavailableTimeDateInput.min = today;
        initializeWalkInTimeOptions();

        // Initialize calendar (only if the calendar markup exists)
        if (document.getElementById('calendarGrid')) {
            renderCalendar();
        }

        // Load sessions
        await loadUserSessions();
        await loadUnavailableDates();
        renderCalendar();
        maybeNotifyUpcomingSessions();

        // Show appropriate view
        if (isAdmin) {
            document.getElementById('adminView').style.display = 'block';
            document.getElementById('userView').style.display = 'none';
            await loadAdminBookings();
        } else {
            document.getElementById('userView').style.display = 'block';
            document.getElementById('adminView').style.display = 'none';
        }

        // Keep student and admin views synchronized in real time
        subscribeToBookingsRealtime();
        window.setInterval(() => {
            if (!isAdmin) refreshPastBookingOptions();
        }, 15_000);

    } catch (error) {
        console.error('Error initializing guidance counselling:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to initialize the page. Please refresh and try again.', 'error');
        }
    }
}

// Check admin status
async function checkAdminStatus() {
    try {
        // Check users.is_admin
        const { data: userData } = await supabase
            .from('users')
            .select('is_admin')
            .eq('id', currentUser.id)
            .maybeSingle();

        if (userData?.is_admin) {
            return true;
        }

        // Check admins table
        const { data: adminData } = await supabase
            .from('admins')
            .select('user_id')
            .eq('user_id', currentUser.id)
            .maybeSingle();

        return !!adminData;
    } catch (error) {
        console.error('Error checking admin status:', error);
        return false;
    }
}

// Setup event listeners
function setupEventListeners() {
    // Calendar navigation (elements may not exist on all layouts)
    document.getElementById('prevMonth')?.addEventListener('click', () => {
        currentMonth.setMonth(currentMonth.getMonth() - 1);
        renderCalendar();
    });

    document.getElementById('nextMonth')?.addEventListener('click', () => {
        currentMonth.setMonth(currentMonth.getMonth() + 1);
        renderCalendar();
    });

    // Custom calendar disables weekends, past dates, and admin-blocked dates.
    document.getElementById('sessionDatePicker')?.addEventListener('click', () => {
        const calendar = document.getElementById('bookingCalendar');
        if (!calendar) return;
        closeGuidanceSelectMenus();
        closeAuxiliaryDatePickers();
        const isOpening = calendar.classList.contains('hidden');
        calendar.classList.toggle('hidden', !isOpening);
        document.getElementById('sessionDatePicker').setAttribute('aria-expanded', String(isOpening));
        if (isOpening) renderCalendar();
    });
    document.getElementById('bookingCalendar')?.addEventListener('click', event => event.stopPropagation());
    document.addEventListener('click', event => {
        if (!event.target.closest('.guidance-select-custom')) closeGuidanceSelectMenus();
        if (event.target.closest('.guidance-date-control')) {
            closeGuidanceSelectMenus();
            return;
        }
        closeBookingCalendar();
        closeAuxiliaryDatePickers();
    });
    setupAuxiliaryDatePickers();
    setupCustomGuidanceSelects();

    // Time selection
    document.getElementById('sessionTime')?.addEventListener('change', (e) => {
        selectedTime = e.target.value;
        updateBookButton();
    });

    // Topic selection
    document.getElementById('sessionTopic')?.addEventListener('change', updateBookButton);

    // Reservation acknowledgment
    document.getElementById('bookingConfirm')?.addEventListener('change', updateBookButton);

    // Schedule button
    document.getElementById('scheduleBtn')?.addEventListener('click', scheduleSession);

    // Admin tabs
    document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            switchTab(tab);
        });
    });

    // Add unavailable date (admin)
    document.getElementById('addUnavailableDate')?.addEventListener('click', addUnavailableDate);

    // Block a specific time slot (admin)
    document.getElementById('addUnavailableTime')?.addEventListener('click', addUnavailableTime);

    document.getElementById('cancelWalkInBtn')?.addEventListener('click', cancelWalkInForm);
    document.getElementById('walkInForm')?.addEventListener('submit', recordWalkInAppointment);
    document.querySelectorAll('input[name="walkInReferralType"]').forEach(radio => {
        radio.addEventListener('change', updateWalkInReferralFields);
    });

    // Success modal
    document.getElementById('closeSuccessModal')?.addEventListener('click', () => {
        const m = document.getElementById('successModal');
        if (m) m.style.display = 'none';
    });

    document.getElementById('closeSuccessBtn')?.addEventListener('click', () => {
        const m = document.getElementById('successModal');
        if (m) m.style.display = 'none';
    });
}

function setupCustomGuidanceSelects() {
    document.querySelectorAll('.guidance-select-wrap').forEach(wrapper => {
        const select = wrapper.querySelector('select.guidance-select');
        if (!select || wrapper.classList.contains('guidance-select-custom')) return;

        wrapper.classList.add('guidance-select-custom');
        wrapper.dataset.selectId = select.id;
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.id = `${select.id}Picker`;
        trigger.className = 'session-date-picker guidance-select-trigger';
        trigger.setAttribute('role', 'combobox');
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-controls', `${select.id}Options`);
        trigger.setAttribute('aria-required', String(select.required));

        const value = document.createElement('span');
        value.className = 'guidance-select-value';
        const caret = document.createElement('span');
        caret.className = 'session-date-caret';
        caret.setAttribute('aria-hidden', 'true');
        caret.textContent = '▾';
        trigger.append(value, caret);

        const menu = document.createElement('div');
        menu.className = 'guidance-select-menu hidden';
        menu.id = `${select.id}Options`;
        menu.setAttribute('role', 'listbox');
        menu.setAttribute('aria-labelledby', trigger.id);

        const label = document.querySelector(`label[for="${select.id}"]`);
        if (label) {
            label.htmlFor = trigger.id;
        } else {
            trigger.setAttribute('aria-label', select.getAttribute('aria-label') || select.options[0]?.textContent?.trim() || 'Choose an option');
        }

        wrapper.insertBefore(trigger, select);
        wrapper.insertBefore(menu, select);
        select.classList.add('guidance-select-source');
        select.setAttribute('aria-hidden', 'true');
        select.tabIndex = -1;

        trigger.addEventListener('click', () => toggleGuidanceSelect(select));
        trigger.addEventListener('keydown', event => handleGuidanceSelectTriggerKeydown(event, select));
        select.addEventListener('change', () => syncGuidanceSelect(select));
        if (typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(() => syncGuidanceSelect(select));
            observer.observe(select, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['disabled', 'label', 'selected', 'value']
            });
        }
        syncGuidanceSelect(select);
    });
}

function syncGuidanceSelect(select) {
    const wrapper = select.closest('.guidance-select-wrap');
    const trigger = wrapper?.querySelector('.guidance-select-trigger');
    const menu = wrapper?.querySelector('.guidance-select-menu');
    if (!wrapper || !trigger || !menu) return;

    const selectedOption = select.options[select.selectedIndex];
    const currentValue = selectedOption?.textContent.trim() || '';
    trigger.querySelector('.guidance-select-value').textContent = currentValue;
    trigger.classList.toggle('is-placeholder', !select.value);
    trigger.disabled = select.disabled;
    trigger.setAttribute('aria-disabled', String(select.disabled));
    trigger.setAttribute('aria-required', String(select.required));
    menu.setAttribute('aria-labelledby', trigger.id);

    const wasOpen = !menu.classList.contains('hidden');
    const activeIndex = Number(trigger.dataset.activeOptionIndex);
    menu.replaceChildren();
    [...select.options].forEach((option, index) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.id = `${select.id}Option${index}`;
        item.className = 'guidance-select-option';
        item.dataset.optionIndex = String(index);
        item.tabIndex = -1;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(index === select.selectedIndex));
        item.setAttribute('aria-disabled', String(option.disabled));
        if (!option.value) item.dataset.placeholder = 'true';
        item.disabled = option.disabled || select.disabled;
        item.textContent = option.textContent.trim();
        item.classList.toggle('selected', index === select.selectedIndex);
        item.addEventListener('click', () => chooseGuidanceSelectOption(select, index));
        item.addEventListener('keydown', event => handleGuidanceSelectOptionKeydown(event, select, index));
        menu.appendChild(item);
    });

    if (select.disabled && wasOpen) closeGuidanceSelectMenus();
    else if (wasOpen && Number.isInteger(activeIndex)) focusGuidanceSelectOption(select, activeIndex);
}

function toggleGuidanceSelect(select, keyboard = false, direction = 1) {
    const wrapper = select.closest('.guidance-select-wrap');
    const trigger = wrapper?.querySelector('.guidance-select-trigger');
    const menu = wrapper?.querySelector('.guidance-select-menu');
    if (!wrapper || !trigger || !menu || select.disabled) return;

    if (!menu.classList.contains('hidden')) {
        closeGuidanceSelectMenus();
        return;
    }

    closeBookingCalendar();
    closeAuxiliaryDatePickers();
    closeGuidanceSelectMenus(wrapper);
    menu.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    const selectedIndex = select.selectedIndex;
    const initialIndex = keyboard && direction < 0
        ? [...select.options].map((_, index) => index).reverse().find(index => !select.options[index].disabled)
        : selectedIndex;
    if (keyboard) focusGuidanceSelectOption(select, initialIndex);
}

function closeGuidanceSelectMenus(exceptWrapper = null) {
    document.querySelectorAll('.guidance-select-wrap.guidance-select-custom').forEach(wrapper => {
        if (wrapper === exceptWrapper) return;
        wrapper.querySelector('.guidance-select-menu')?.classList.add('hidden');
        const trigger = wrapper.querySelector('.guidance-select-trigger');
        trigger?.setAttribute('aria-expanded', 'false');
        trigger?.removeAttribute('aria-activedescendant');
        if (trigger) delete trigger.dataset.activeOptionIndex;
    });
}

function focusGuidanceSelectOption(select, index, direction = 1) {
    const wrapper = select.closest('.guidance-select-wrap');
    const trigger = wrapper?.querySelector('.guidance-select-trigger');
    const options = [...(wrapper?.querySelectorAll('.guidance-select-option:not(:disabled)') || [])];
    if (!trigger || !options.length) return;
    const selected = direction < 0
        ? [...options].reverse().find(option => Number(option.dataset.optionIndex) <= index) || options[options.length - 1]
        : options.find(option => Number(option.dataset.optionIndex) >= index) || options[0];
    trigger.dataset.activeOptionIndex = selected.dataset.optionIndex;
    trigger.setAttribute('aria-activedescendant', selected.id);
    selected.focus();
}

function chooseGuidanceSelectOption(select, index) {
    const option = select.options[index];
    const trigger = select.closest('.guidance-select-wrap')?.querySelector('.guidance-select-trigger');
    if (!option || option.disabled || select.disabled) return;
    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    syncGuidanceSelect(select);
    closeGuidanceSelectMenus();
    trigger?.focus();
}

function handleGuidanceSelectTriggerKeydown(event, select) {
    const wrapper = select.closest('.guidance-select-wrap');
    const menu = wrapper?.querySelector('.guidance-select-menu');
    const trigger = wrapper?.querySelector('.guidance-select-trigger');
    if (!menu || !trigger || select.disabled) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        const direction = event.key === 'ArrowUp' || event.key === 'End' ? -1 : 1;
        if (menu.classList.contains('hidden')) toggleGuidanceSelect(select, true, direction);
        else {
            const activeIndex = Number(trigger.dataset.activeOptionIndex);
            if (event.key === 'Home') focusGuidanceSelectOption(select, 0, 1);
            else if (event.key === 'End') focusGuidanceSelectOption(select, select.options.length - 1, -1);
            else focusGuidanceSelectOption(select, activeIndex + direction, direction);
        }
    } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (menu.classList.contains('hidden')) toggleGuidanceSelect(select, true);
        else {
            const activeIndex = Number(trigger.dataset.activeOptionIndex);
            if (Number.isInteger(activeIndex)) chooseGuidanceSelectOption(select, activeIndex);
            else closeGuidanceSelectMenus();
        }
    } else if (event.key === 'Escape' && !menu.classList.contains('hidden')) {
        event.preventDefault();
        closeGuidanceSelectMenus();
        trigger.focus();
    }
}

function handleGuidanceSelectOptionKeydown(event, select, index) {
    const trigger = select.closest('.guidance-select-wrap')?.querySelector('.guidance-select-trigger');
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        focusGuidanceSelectOption(select, index + direction, direction);
    } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        const targetIndex = event.key === 'Home'
            ? 0
            : select.options.length - 1;
        focusGuidanceSelectOption(select, targetIndex, event.key === 'Home' ? 1 : -1);
    } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        chooseGuidanceSelectOption(select, index);
    } else if (event.key === 'Escape') {
        event.preventDefault();
        closeGuidanceSelectMenus();
        trigger?.focus();
    } else if (event.key === 'Tab') {
        closeGuidanceSelectMenus();
    }
}

function setupAuxiliaryDatePickers() {
    document.querySelectorAll('.guidance-date-control[data-date-input]').forEach(control => {
        const inputId = control.dataset.dateInput;
        const input = document.getElementById(inputId);
        const button = control.querySelector('.session-date-picker');
        const calendar = control.querySelector('.booking-calendar');
        const grid = control.querySelector('[data-date-grid]');
        if (!input || !button || !calendar || !grid) return;

        const today = getManilaDateParts();
        auxiliaryDatePickerMonths.set(inputId, new Date(today.year, today.month - 1, 1, 12));
        updateGuidanceDatePickerLabel(inputId);

        button.addEventListener('click', () => {
            closeBookingCalendar();
            closeAuxiliaryDatePickers(control);
            const isOpening = calendar.classList.contains('hidden');
            calendar.classList.toggle('hidden', !isOpening);
            button.setAttribute('aria-expanded', String(isOpening));
            if (isOpening) {
                if (input.value) {
                    const [year, month] = input.value.split('-').map(Number);
                    auxiliaryDatePickerMonths.set(inputId, new Date(year, month - 1, 1, 12));
                }
                renderAuxiliaryDateCalendar(control, inputId);
            }
        });

        calendar.querySelector('[data-date-prev]')?.addEventListener('click', () => {
            const month = auxiliaryDatePickerMonths.get(inputId);
            month.setMonth(month.getMonth() - 1);
            renderAuxiliaryDateCalendar(control, inputId);
        });
        calendar.querySelector('[data-date-next]')?.addEventListener('click', () => {
            const month = auxiliaryDatePickerMonths.get(inputId);
            month.setMonth(month.getMonth() + 1);
            renderAuxiliaryDateCalendar(control, inputId);
        });
        grid.addEventListener('click', event => {
            const dayButton = event.target.closest('.calendar-day[data-date]');
            if (!dayButton || dayButton.disabled) return;
            input.value = dayButton.dataset.date;
            updateGuidanceDatePickerLabel(inputId);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            calendar.classList.add('hidden');
            button.setAttribute('aria-expanded', 'false');
        });
    });
}

function closeAuxiliaryDatePickers(exceptControl = null) {
    document.querySelectorAll('.guidance-date-control[data-date-input]').forEach(control => {
        if (control === exceptControl) return;
        control.querySelector('.booking-calendar')?.classList.add('hidden');
        control.querySelector('.session-date-picker')?.setAttribute('aria-expanded', 'false');
    });
}

function updateGuidanceDatePickerLabel(inputId) {
    const control = document.querySelector(`.guidance-date-control[data-date-input="${inputId}"]`);
    const input = document.getElementById(inputId);
    const label = control?.querySelector('[data-date-label]');
    if (label) label.textContent = input?.value ? formatBookingDate(input.value) : 'Choose a date';
}

function renderAuxiliaryDateCalendar(control, inputId) {
    const grid = control.querySelector('[data-date-grid]');
    const monthYear = control.querySelector('[data-date-month]');
    const input = document.getElementById(inputId);
    const monthDate = auxiliaryDatePickerMonths.get(inputId);
    if (!grid || !monthYear || !input || !monthDate) return;

    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();
    monthYear.textContent = monthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const firstDay = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const today = getManilaDateString();
    let html = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
        .map(day => `<div class="calendar-day-header">${day}</div>`).join('');

    for (let i = 0; i < firstDay.getDay(); i++) html += '<div class="calendar-day empty"></div>';
    for (let day = 1; day <= daysInMonth; day++) {
        const dateKey = dateKeyFromParts(year, month, day);
        const disabled = (input.min && dateKey < input.min) || (input.max && dateKey > input.max);
        let classes = 'calendar-day';
        if (dateKey === today) classes += ' today';
        if (dateKey === input.value) classes += ' selected';
        if (disabled) classes += ' disabled';
        html += `<button type="button" class="${classes}" data-date="${dateKey}" aria-label="${dateKey}"${disabled ? ' disabled aria-disabled="true"' : ''}>${day}</button>`;
    }
    grid.innerHTML = html;
}

// Build walk-in options from the same source and formatter as online booking.
function initializeWalkInTimeOptions() {
    const select = document.getElementById('walkInTime');
    if (!select) return;
    select.innerHTML = '<option value="">Select a time slot</option>';
    TIME_SLOTS.forEach(time => {
        const option = document.createElement('option');
        option.value = time;
        option.textContent = formatTimeSlot(time);
        select.appendChild(option);
    });
    const dateInput = document.getElementById('walkInDate');
    if (dateInput) dateInput.max = new Date().toLocaleDateString('en-CA');
}

function cancelWalkInForm() {
    if (isRecordingWalkIn) return;
    resetWalkInForm();
    switchTab('bookings');
}

function resetWalkInForm() {
    document.getElementById('walkInForm')?.reset();
    ['walkInTime', 'walkInTopic'].forEach(id => {
        const select = document.getElementById(id);
        if (select) syncGuidanceSelect(select);
    });
    updateGuidanceDatePickerLabel('walkInDate');
    document.getElementById('walkInReferredByGroup')?.classList.add('hidden');
    document.getElementById('walkInReferredBy')?.removeAttribute('required');
    document.getElementById('walkInFormError').textContent = '';
    document.querySelectorAll('.walk-in-error').forEach(error => { error.textContent = ''; });
    document.querySelectorAll('#walkInForm [aria-invalid="true"]').forEach(field => field.removeAttribute('aria-invalid'));
    updateWalkInReferralFields();
}

function updateWalkInReferralFields() {
    const type = document.querySelector('input[name="walkInReferralType"]:checked')?.value;
    const group = document.getElementById('walkInReferredByGroup');
    const referredBy = document.getElementById('walkInReferredBy');
    const isReferred = type === 'referred';
    group?.classList.toggle('hidden', !isReferred);
    if (!referredBy) return;
    referredBy.required = isReferred;
    if (isReferred) {
        referredBy.focus();
    } else {
        referredBy.value = '';
        referredBy.removeAttribute('aria-invalid');
        document.getElementById('walkInReferredByError').textContent = '';
    }
}

function setWalkInFieldError(fieldId, errorId, message) {
    const field = document.getElementById(fieldId);
    const error = document.getElementById(errorId);
    if (error) error.textContent = message;
    if (field) {
        if (message) field.setAttribute('aria-invalid', 'true');
        else field.removeAttribute('aria-invalid');
    }
    const selectTrigger = document.querySelector(`.guidance-select-wrap[data-select-id="${fieldId}"] .guidance-select-trigger`);
    if (selectTrigger) {
        if (message) selectTrigger.setAttribute('aria-invalid', 'true');
        else selectTrigger.removeAttribute('aria-invalid');
    }
    if (fieldId === 'walkInDate') {
        const dateButton = document.getElementById('walkInDatePicker');
        if (dateButton) {
            if (message) dateButton.setAttribute('aria-invalid', 'true');
            else dateButton.removeAttribute('aria-invalid');
        }
    }
}

async function recordWalkInAppointment(event) {
    event.preventDefault();
    if (!isAdmin || isRecordingWalkIn) return;

    const date = document.getElementById('walkInDate').value;
    const time = document.getElementById('walkInTime').value;
    const topic = document.getElementById('walkInTopic').value.trim();
    const notes = document.getElementById('walkInNotes').value.trim();
    const referralType = document.querySelector('input[name="walkInReferralType"]:checked')?.value || '';
    const referredBy = referralType === 'referred' ? document.getElementById('walkInReferredBy').value.trim() : '';
    let valid = true;
    const requiredErrors = [
        ['walkInDate', 'walkInDateError', date ? '' : 'Select the date of the visit.'],
        ['walkInTime', 'walkInTimeError', time ? '' : 'Select a time slot.'],
        ['walkInTopic', 'walkInTopicError', topic ? '' : 'Select the topic or reason for the visit.']
    ];
    requiredErrors.forEach(([fieldId, errorId, message]) => {
        setWalkInFieldError(fieldId, errorId, message);
        if (message) valid = false;
    });
    const referralError = referralType ? '' : 'Select Self-referred or Referred.';
    document.getElementById('walkInReferralTypeError').textContent = referralError;
    if (referralError) valid = false;
    const referredByError = referralType === 'referred' && !referredBy ? 'Enter the name of the referring person.' : '';
    setWalkInFieldError('walkInReferredBy', 'walkInReferredByError', referredByError);
    if (referredByError) valid = false;
    const formError = document.getElementById('walkInFormError');
    formError.textContent = '';
    if (!valid) return;

    const recordButton = document.getElementById('recordWalkInBtn');
    const cancelButton = document.getElementById('cancelWalkInBtn');
    isRecordingWalkIn = true;
    recordButton.disabled = true;
    recordButton.textContent = 'Recording…';
    cancelButton.disabled = true;
    try {
        const { error } = await supabase.rpc('gcfs_record_walk_in_appointment', {
            p_session_date: date,
            p_time_slot: time,
            p_topic: topic,
            p_notes: notes || null,
            p_referral_type: referralType,
            p_referred_by: referredBy || null
        });
        if (error) throw error;

        resetWalkInForm();
        CustomAlert.show('Walk-in recorded', 'The walk-in appointment was added to All Bookings and the Audit Log.', 'success');
        switchTab('bookings');
        await loadAuditLog();
    } catch (error) {
        console.error('Error recording walk-in appointment:', error);
        const errorText = String(error?.message || '');
        formError.textContent = errorText.toLowerCase().includes('already booked')
            ? 'That date and time already has an active booking. Choose another timeslot.'
            : ['PGRST202', '42883'].includes(String(error?.code || '')) || /gcfs_record_walk_in_appointment/i.test(errorText)
                ? 'Walk-in recording is not enabled in the database yet. Apply the counselling walk-in migration, then try again.'
                : 'Could not record the walk-in. Please check the details and try again.';
    } finally {
        isRecordingWalkIn = false;
        recordButton.disabled = false;
        recordButton.textContent = 'Record';
        cancelButton.disabled = false;
    }
}

// Render calendar
function renderCalendar() {
    const grid = document.getElementById('calendarGrid');
    const monthYear = document.getElementById('monthYear');
    if (!grid || !monthYear) return;
    
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    
    monthYear.textContent = currentMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    const daysInMonth = lastDay.getDate();
    const startingDayOfWeek = firstDay.getDay();
    
    let html = '';
    
    // Day headers
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    days.forEach(day => {
        html += `<div class="calendar-day-header">${day}</div>`;
    });
    
    // Empty cells for days before first day of month
    for (let i = 0; i < startingDayOfWeek; i++) {
        html += '<div class="calendar-day empty"></div>';
    }
    
    // Days of the month
    for (let day = 1; day <= daysInMonth; day++) {
        const dateKey = dateKeyFromParts(year, month, day);
        const isToday = dateKey === getManilaDateString();
        const isUnavailable = isUnavailableBookingDate(dateKey);
        
        let classes = 'calendar-day';
        if (isToday) classes += ' today';
        if (isUnavailable) classes += ' disabled';
        if (selectedDate === dateKey) classes += ' selected';
        
        html += `<button type="button" class="${classes}" data-date="${dateKey}"${isUnavailable ? ' disabled aria-disabled="true"' : ''} aria-label="${dateKey}">${day}</button>`;
    }
    
    grid.innerHTML = html;
    
    // Add click listeners to calendar days
    grid.querySelectorAll('.calendar-day:not(.empty):not(:disabled)').forEach(day => {
        day.addEventListener('click', (e) => {
            const date = e.currentTarget.dataset.date;
            selectDate(date);
        });
    });
}

// Select a date
function selectDate(date) {
    if (isUnavailableBookingDate(date)) return;
    selectedDate = date;
    selectedTime = null;
    document.getElementById('sessionDate').value = date;
    document.getElementById('sessionDateLabel').textContent = formatBookingDate(date);
    closeBookingCalendar();
    renderCalendar();
    resetTimeSlotSelect();
    const timeSelect = document.getElementById('sessionTime');
    if (timeSelect) {
        timeSelect.disabled = true;
        timeSelect.innerHTML = '<option value="">Checking availability…</option>';
    }
    updateBookButton();
    onSessionDateSelected(date);
}

function clearSessionDateSelection() {
    selectedDate = null;
    selectedTime = null;
    const dateInput = document.getElementById('sessionDate');
    const dateLabel = document.getElementById('sessionDateLabel');
    if (dateInput) dateInput.value = '';
    if (dateLabel) dateLabel.textContent = 'Choose a date';
    resetTimeSlotSelect();
    closeBookingCalendar();
    renderCalendar();
}

// Load available time slots for a date (legacy calendar-grid layout)
async function loadAvailableTimeSlots(date) {
    const timeGrid = document.getElementById('timeGrid');
    if (!timeGrid || !date) return;
    timeGrid.innerHTML = '<div class="loading">Loading available times...</div>';

    try {
        // Get existing bookings for this date
        const { data: bookings } = await supabase
            .from('counselling_bookings')
            .select('time_slot')
            .eq('session_date', date)
            .eq('status', 'scheduled');

        const bookedTimes = bookings?.map(b => b.time_slot) || [];

        let html = '';
        TIME_SLOTS.forEach(time => {
            const isBooked = bookedTimes.includes(time);
            const isAvailable = !isBooked;
            
            html += `
                <div class="time-slot ${isAvailable ? 'available' : 'booked'}" data-time="${time}">
                    ${formatTime(time)}
                </div>
            `;
        });

        timeGrid.innerHTML = html;

        // Add click listeners
        timeGrid.querySelectorAll('.time-slot.available').forEach(slot => {
            slot.addEventListener('click', (e) => {
                selectedTime = e.target.dataset.time;
                document.getElementById('sessionTime').value = selectedTime;
                
                // Update selected state
                timeGrid.querySelectorAll('.time-slot').forEach(s => s.classList.remove('selected'));
                e.target.classList.add('selected');
                
                updateBookButton();
            });
        });

    } catch (error) {
        console.error('Error loading time slots:', error);
        timeGrid.innerHTML = '<div class="error">Failed to load time slots</div>';
    }
}

// Format time for display (e.g. "9:00 AM")
function formatTime(time) {
    if (!time) return '';
    const [hours, minutes] = time.split(':');
    const hour = parseInt(hours, 10);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour > 12 ? hour - 12 : (hour === 0 ? 12 : hour);
    return `${displayHour}:00 ${ampm}`;
}

// Format time slot range for display (e.g. "9:00 AM - 10:00 AM")
function formatTimeSlot(time) {
    if (!time) return '';
    const hour = parseInt(time.split(':')[0], 10);
    const endHour = hour + 1;
    const startAmpm = hour >= 12 ? 'PM' : 'AM';
    const endAmpm = endHour >= 12 ? 'PM' : 'AM';
    const startDisp = hour > 12 ? hour - 12 : (hour === 0 ? 12 : hour);
    const endDisp = endHour > 12 ? endHour - 12 : (endHour === 0 ? 12 : endHour);
    return `${startDisp}:00 ${startAmpm} - ${endDisp}:00 ${endAmpm}`;
}

function getManilaDateParts(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(now);
    return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
}

function getManilaDateString(now = new Date()) {
    const parts = getManilaDateParts(now);
    return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function dateKeyFromParts(year, monthIndex, day) {
    return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isUnavailableBookingDate(dateKey) {
    const dayOfWeek = new Date(`${dateKey}T12:00:00+08:00`).getUTCDay();
    return unavailableDatesLoadFailed || dateKey < getManilaDateString() || dayOfWeek === 0 || dayOfWeek === 6 || unavailableDatesSet.has(dateKey);
}

function formatBookingDate(dateKey) {
    return new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Manila', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
    }).format(new Date(`${dateKey}T12:00:00+08:00`));
}

function closeBookingCalendar() {
    document.getElementById('bookingCalendar')?.classList.add('hidden');
    document.getElementById('sessionDatePicker')?.setAttribute('aria-expanded', 'false');
}

// ─── Booking slot management (student view) ─────────────────────────────────

// Called when the student picks a date — blocks unavailable dates/weekends and
// refreshes which time slots are already taken.
async function onSessionDateSelected(date) {
    if (!date) return;

    // Reject past dates outright
    if (isPastBookingDateTime(date, '23:59')) {
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Date unavailable', 'That date has already passed. Please pick a future date.', 'warning');
        }
        clearSessionDateSelection();
        return;
    }

    // Check if weekend
    const dayOfWeek = new Date(`${date}T12:00:00+08:00`).getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Weekend unavailable', 'Counselling sessions are only available Monday through Friday. Please pick a weekday.', 'warning');
        }
        clearSessionDateSelection();
        return;
    }

    if (unavailableDatesSet.has(date)) {
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Date unavailable', 'That date has been marked unavailable for counselling. Please pick another date.', 'warning');
        }
        clearSessionDateSelection();
        return;
    }
    await loadBookedSlotsForDate(date);
}

function slotOverlapsAny(startTime, existingTimes) {
    const [hour, minute] = String(startTime).split(':').map(Number);
    const start = hour * 60 + (minute || 0);
    return [...existingTimes].some(existing => {
        const [existingHour, existingMinute] = String(existing).split(':').map(Number);
        const existingStart = existingHour * 60 + (existingMinute || 0);
        return start < existingStart + 60 && existingStart < start + 60;
    });
}

// Rebuild the time <select>, disabling slots that are pending/scheduled.
function resetTimeSlotSelect() {
    const select = document.getElementById('sessionTime');
    if (!select) return;
    select.disabled = true;
    select.innerHTML = `<option value="">${selectedDate ? 'Checking availability…' : 'Select a date first'}</option>`;
    TIME_SLOTS.forEach(t => {
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = formatTimeSlot(t);
        select.appendChild(opt);
    });
    syncGuidanceSelect(select);
    selectedTime = '';
    updateBookButton();
}

// Fetch taken slots + admin-blocked times for a date and mark them disabled.
async function loadBookedSlotsForDate(date) {
    const requestId = ++slotAvailabilityRequestId;
    const previousSelection = document.getElementById('sessionTime')?.value || selectedTime;
    const bookedForDate = new Set();
    const blockedTimes = new Set();
    bookedSlotsLoadFailed = false;
    let bookingRowsLoaded = false;
    try {
        // gcfs_booked_slots() exposes only date/time/status so
        // students can see booked slots without reading other bookings.
        const { data: slots, error } = await supabase
            .rpc('gcfs_booked_slots');

        if (error) throw error;
        if (Array.isArray(slots)) {
            slots.forEach(s => {
                if (String(s.session_date || '') !== date) return;
                if (s.status && !['pending', 'scheduled'].includes(String(s.status).toLowerCase())) return;
                const t = String(s.time_slot || '').slice(0, 5);
                if (t) bookedForDate.add(t);
            });
            bookingRowsLoaded = true;
        }
    } catch (e) {
        console.warn('Could not load booked slots via RPC:', e);
    }
    if (!bookingRowsLoaded) {
        try {
            const { data: directSlots, error } = await supabase
                .from('counselling_bookings')
                .select('session_date, time_slot, status')
                .eq('session_date', date)
                .in('status', ['pending', 'scheduled']);
            if (error) throw error;
            (directSlots || []).forEach(s => bookedForDate.add(String(s.time_slot || '').slice(0, 5)));
            bookingRowsLoaded = true;
        } catch (error) {
            console.warn('Could not load booked slot details:', error);
        }
    }

    // Admin-blocked time slots for this date.
    try {
        const { data: blocked, error } = await supabase
            .from('counselling_unavailable_times')
            .select('time_slot')
            .eq('unavailable_date', date);
        if (error) throw error;
        (blocked || []).forEach(b => {
            const t = String(b.time_slot || '').slice(0, 5);
            if (t) blockedTimes.add(t);
        });
    } catch (error) {
        console.warn('Could not load unavailable times:', error);
        bookedSlotsLoadFailed = true;
    }
    if (!bookingRowsLoaded) bookedSlotsLoadFailed = true;

    if (selectedDate !== date || requestId !== slotAvailabilityRequestId) return;
    bookedSlotsForDate = bookedForDate;
    const select = document.getElementById('sessionTime');
    if (!select || selectedDate !== date) return;
    select.innerHTML = '<option value="">Select a time slot</option>';
    let availableCount = 0;
    TIME_SLOTS.forEach(t => {
        const booked = slotOverlapsAny(t, bookedForDate);
        const blocked = slotOverlapsAny(t, blockedTimes);
        const passed = isPastBookingDateTime(date, t);
        const unavailable = booked || blocked || passed || bookedSlotsLoadFailed;
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = bookedSlotsLoadFailed
            ? `${formatTimeSlot(t)} — Availability could not be checked`
            : booked
            ? `${formatTimeSlot(t)} — Fully Booked`
            : blocked
                ? `${formatTimeSlot(t)} — Unavailable`
                : passed
                    ? `${formatTimeSlot(t)} — Passed`
                    : formatTimeSlot(t);
        if (unavailable) {
            opt.disabled = true;
        } else {
            availableCount++;
        }
        select.appendChild(opt);
    });

    if (availableCount === 0) {
        const opt = document.createElement('option');
        opt.value = "";
        opt.textContent = bookedSlotsLoadFailed
            ? '— Availability could not be checked —'
            : '— No timeslots are available for this date —';
        opt.disabled = true;
        opt.selected = true;
        select.appendChild(opt);
    }

    const retainedSelection = previousSelection
        ? [...select.options].find(option => option.value === previousSelection && !option.disabled)
        : null;
    if (retainedSelection) {
        select.value = previousSelection;
        selectedTime = previousSelection;
    } else {
        selectedTime = '';
    }
    select.disabled = false;
    updateBookButton();
}

// ─── Admin helpers ───────────────────────────────────────────────────────────

// Collect user ids of everyone who should get booking notifications
// (admins table + users.is_admin), excluding the current user.
async function getAdminUserIds() {
    const ids = new Set();
    // Preferred: security-definer RPC (works even when students can't
    // read the admins table or other users' rows under RLS).
    try {
        const { data: rpcIds, error } = await supabase.rpc('gcfs_admin_user_ids');
        if (!error && Array.isArray(rpcIds)) {
            rpcIds.forEach(id => id && ids.add(id));
            if (currentUser?.id) ids.delete(currentUser.id);
            return [...ids];
        }
    } catch (e) { console.warn('admin ids RPC failed:', e); }
    // Fallback: direct table reads (works for admins)
    try {
        const { data: adminRows } = await supabase.from('admins').select('user_id');
        (adminRows || []).forEach(a => a.user_id && ids.add(a.user_id));
    } catch (e) { console.warn('admins lookup failed:', e); }
    try {
        const { data: adminUsers } = await supabase.from('users').select('id').eq('is_admin', true);
        (adminUsers || []).forEach(u => u.id && ids.add(u.id));
    } catch (e) { console.warn('is_admin lookup failed:', e); }
    if (currentUser?.id) ids.delete(currentUser.id);
    return [...ids];
}

async function insertNotification(recipientId, type, title, message) {
    try {
        const { error } = await supabase.from('notifications').insert({
            user_id: recipientId,
            actor_id: currentUser?.id || null,
            type,
            title,
            message,
            is_read: false
        });
        if (error) console.warn('Notification insert failed:', error.message || error);
    } catch (e) {
        console.warn('Notification insert failed:', e);
    }
}

// Append an entry to the counselling audit log (SQL/028). Silent on failure.
async function logCounsellingAudit(action, bookingId, details) {
    try {
        const actorName = currentUserProfile?.full_name || currentUserProfile?.username || null;
        await supabase.from('counselling_audit_log').insert({
            booking_id: bookingId || null,
            action,
            actor_id: currentUser?.id || null,
            actor_name: actorName,
            details: details || null
        });
    } catch (e) {
        console.warn('Audit log insert failed:', e?.message || e);
    }
}

function studentDisplayName(user) {
    return currentUserProfile?.full_name
        || currentUserProfile?.username
        || user?.full_name
        || user?.username
        || user?.email
        || 'A student';
}

// Update book button state
function updateBookButton() {
    const btn = document.getElementById('scheduleBtn');
    const date = document.getElementById('sessionDate')?.value;
    const time = document.getElementById('sessionTime')?.value;
    const topic = document.getElementById('sessionTopic')?.value;
    const confirmOk = document.getElementById('bookingConfirm')?.checked;

    btn.disabled = !(date && time && topic && confirmOk);
}

// True if the chosen date+time is already in the past (slot start time).
function isPastBookingDateTime(dateStr, timeStr) {
    if (!dateStr || !timeStr) return false;
    const [h, m] = String(timeStr).split(':').map(Number);
    const now = getManilaDateParts();
    const today = `${now.year}-${String(now.month).padStart(2, '0')}-${String(now.day).padStart(2, '0')}`;
    if (dateStr < today) return true;
    if (dateStr > today) return false;
    const slotMinutes = h * 60 + (m || 0);
        const nowMinutes = now.hour * 60 + now.minute;
    return slotMinutes < nowMinutes;
}

function refreshPastBookingOptions() {
    if (!selectedDate) return;
    const today = getManilaDateString();
    if (selectedDate < today) {
        clearSessionDateSelection();
        return;
    }
    if (selectedDate !== today) return;
    const select = document.getElementById('sessionTime');
    if (!select) return;

    [...select.options].forEach(option => {
        if (!option.value || option.disabled || !isPastBookingDateTime(selectedDate, option.value)) return;
        option.disabled = true;
        option.textContent = `${formatTimeSlot(option.value)} — Passed`;
    });

    if (selectedTime && isPastBookingDateTime(selectedDate, selectedTime)) {
        selectedTime = '';
        select.value = '';
        updateBookButton();
    }
}

// Schedule a session (creates a PENDING booking — admin must approve)
async function scheduleSession() {
    const btn = document.getElementById('scheduleBtn');

    // Recheck constraints for keyboard/programmatic submissions.
    if (!selectedDate || !selectedTime || document.getElementById('sessionDate')?.value !== selectedDate) {
        CustomAlert.show('Incomplete schedule', 'Choose an available date and time before booking.', 'warning');
        return;
    }
    if (isUnavailableBookingDate(selectedDate) || isPastBookingDateTime(selectedDate, selectedTime)) {
        CustomAlert.show('Invalid schedule', 'That date or time is unavailable. Please choose an available future slot.', 'warning');
        return;
    }

    // One active booking per student — re-check server-side state
    try {
        const { count } = await supabase
            .from('counselling_bookings')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', currentUser.id)
            .in('status', ['pending', 'scheduled']);
        if ((count || 0) > 0) {
            CustomAlert.show('Already booked', 'You already have a counselling session booked. Cancel it first if you need a different slot.', 'warning');
            await loadUserSessions();
            return;
        }
    } catch (_) { /* fall through — the insert guard below still applies */ }

    // Max 2 rejected requests per student — after that they must contact the office
    try {
        const { count: rejectedCount } = await supabase
            .from('counselling_bookings')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', currentUser.id)
            .eq('status', 'rejected');
        if ((rejectedCount || 0) >= MAX_STUDENT_REJECTIONS) {
            CustomAlert.show(
                'Booking limit reached',
                `You have reached the maximum of ${MAX_STUDENT_REJECTIONS} declined session requests. Please visit the Guidance Office in person or contact them directly for assistance.`,
                'warning'
            );
            return;
        }
    } catch (_) { /* fall through */ }

    btn.disabled = true;
    btn.textContent = 'Scheduling...';

    try {
        // Friendly early check. The database trigger repeats this atomically
        // under a per-day lock, so simultaneous requests cannot both succeed.
        let clash = false;
        try {
            const { data: bookedRows, error: rpcErr } = await supabase
                .rpc('gcfs_booked_slots');

            if (!rpcErr && bookedRows) {
                const occupied = (bookedRows || [])
                    .filter(r => String(r.session_date || '') === selectedDate &&
                        (!r.status || ['pending', 'scheduled'].includes(String(r.status).toLowerCase())))
                    .map(r => String(r.time_slot || '').slice(0, 5));
                clash = slotOverlapsAny(selectedTime, occupied);
            } else {
                const { data: directClash, error: directError } = await supabase
                    .from('counselling_bookings')
                    .select('time_slot')
                    .eq('session_date', selectedDate)
                    .in('status', ['pending', 'scheduled']);
                if (directError) throw directError;
                clash = slotOverlapsAny(selectedTime, (directClash || []).map(r => String(r.time_slot || '').slice(0, 5)));
            }
        } catch (error) {
            console.warn('Could not pre-check booking overlap; database guard will validate the request:', error);
        }

        if (clash) {
            CustomAlert.show('Slot no longer available', 'That time overlaps an existing appointment. Please pick another time.', 'warning');
            await loadBookedSlotsForDate(selectedDate);
            return;
        }

        // Prevent duplicate bookings by the same student on the same date
        try {
            const { data: userExisting } = await supabase
                .from('counselling_bookings')
                .select('id')
                .eq('user_id', currentUser.id)
                .eq('session_date', selectedDate)
                .in('status', ['pending', 'scheduled'])
                .limit(1);

            if (userExisting && userExisting.length > 0) {
                CustomAlert.show('Already booked', 'You already have an appointment scheduled or pending for this date. Please choose a different date.', 'warning');
                return;
            }
        } catch (_) {}

        const sessionData = {
            user_id: currentUser.id,
            session_date: selectedDate,
            time_slot: selectedTime,
            topic: document.getElementById('sessionTopic').value,
            notes: document.getElementById('sessionNotes').value || null,
            status: 'pending',
            appointment_source: 'online',
            created_at: new Date().toISOString()
        };

        let { data, error } = await supabase
            .from('counselling_bookings')
            .insert([sessionData])
            .select();

        // Keep online booking available on deployments awaiting the source
        // migration or a refreshed PostgREST schema cache.
        if (error && /appointment_source/i.test(String(error.message || '')) &&
            ['42703', 'PGRST204'].includes(String(error.code || ''))) {
            const legacySessionData = { ...sessionData };
            delete legacySessionData.appointment_source;
            ({ data, error } = await supabase
                .from('counselling_bookings')
                .insert([legacySessionData])
                .select());
        }

        if (error) throw error;

        await logCounsellingAudit('booking_requested', data?.[0]?.id,
            `${studentDisplayName(currentUser)} requested ${selectedDate} ${selectedTime} — ${document.getElementById('sessionTopic').value}`);

        // Notify all admins that a new booking request came in
        const adminIds = await getAdminUserIds();
        const dateLabel = new Date(selectedDate + 'T00:00:00').toLocaleDateString('en-US', {
            weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
        });
        const topicLabel = document.getElementById('sessionTopic').value;
        await Promise.all(adminIds.map(uid => insertNotification(
            uid,
            'counselling_booking_request',
            'New counselling booking request',
            `${studentDisplayName(currentUser)} requested a session on ${dateLabel} at ${formatTime(selectedTime)} (topic: ${topicLabel}). Open Guidance Counselling to approve or reject.`
        )));

        // Show success modal
        const successModal = document.getElementById('successModal');
        if (successModal) successModal.style.display = 'flex';
        const confirmText = successModal?.querySelector('.confirmation-details');
        if (confirmText) {
            confirmText.textContent = 'Your request was sent to the Guidance Office for approval. You will be notified once an admin approves it.';
        }

        // Reset form
        document.getElementById('sessionDate').value = '';
        document.getElementById('sessionDateLabel').textContent = 'Choose a date';
        closeBookingCalendar();
        selectedDate = null;
        resetTimeSlotSelect();
        const topicSelect = document.getElementById('sessionTopic');
        if (topicSelect) {
            topicSelect.value = '';
            syncGuidanceSelect(topicSelect);
        }
        document.getElementById('sessionNotes').value = '';
        const confirmBox = document.getElementById('bookingConfirm');
        if (confirmBox) confirmBox.checked = false;
        selectedTime = null;
        bookedSlotsForDate = new Set();

        // Reload sessions
        await loadUserSessions();

        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Request sent', 'Your counselling request is pending admin approval. You will be notified once it is approved.', 'success');
        }

    } catch (error) {
        console.error('Error scheduling session:', error);
        if (typeof CustomAlert !== 'undefined') {
            const isConflict = ['23P01', '23505'].includes(String(error.code || '')) || /overlap|already booked|unavailable|already passed/i.test(String(error.message || ''));
            CustomAlert.show(isConflict ? 'Slot unavailable' : 'Error',
                isConflict ? 'That slot is no longer available. Please select another date or time.' : 'Failed to schedule session. Please try again.',
                isConflict ? 'warning' : 'error');
        }
    } finally {
        btn.disabled = false;
        btn.textContent = 'Schedule Session';
    }
}

// Load user's upcoming sessions
async function loadUserSessions() {
    try {
        const { data: sessions, error } = await supabase
            .from('counselling_bookings')
            .select('*')
            .eq('user_id', currentUser.id)
            .in('status', ['pending', 'scheduled'])
            .gte('session_date', new Date().toISOString().split('T')[0])
            .order('session_date', { ascending: true });

        if (error) throw error;

        // One active booking per student: hide the booking form while a
        // pending/scheduled session exists.
        const hasActive = (sessions || []).length > 0;
        document.getElementById('bookingFormSection')?.classList.toggle('hidden', hasActive);
        document.getElementById('activeBookingNotice')?.classList.toggle('hidden', !hasActive);

        const sessionsList = document.getElementById('upcomingSessionsList');
        
        if (!sessions || sessions.length === 0) {
            sessionsList.innerHTML = '<div class="empty-state"><p>No upcoming sessions scheduled.</p></div>';
            return;
        }

        const statusLabel = { pending: 'Pending approval', scheduled: 'Scheduled' };
        const cancellationsUsed = await countStudentCancellations();
        const cancellationsLeft = Math.max(0, MAX_STUDENT_CANCELLATIONS - cancellationsUsed);

        let html = `<p class="cancellation-usage-note">Cancellations remaining: <strong>${cancellationsLeft} of ${MAX_STUDENT_CANCELLATIONS}</strong> — cancellations must be made at least ${MIN_CANCELLATION_NOTICE_HOURS} hours before the session and require a reason.</p>`;
        sessions.forEach(session => {
            const date = new Date(session.session_date + 'T00:00:00');
            const formattedDate = date.toLocaleDateString('en-US', {
                weekday: 'long',
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });

            const st = session.status || 'scheduled';

            let cancelBtn = '';
            if (!['cancelled', 'completed', 'rejected'].includes(st)) {
                // Keep this actionable so restricted attempts can show the specific warning.
                cancelBtn = `<button class="btn-cancel" onclick="cancelSession('${session.id}')">Cancel Session</button>`;
            }

            html += `
                <div class="session-card">
                    <div class="session-header">
                        <h4>${formattedDate}</h4>
                        <span class="session-time">${formatTime(session.time_slot)}</span>
                    </div>
                    <div class="session-details">
                        <p><strong>Topic:</strong> ${session.topic}</p>
                        ${session.notes ? `<p><strong>Notes:</strong> ${session.notes}</p>` : ''}
                        <p><strong>Status:</strong> <span class="status-badge ${st}">${statusLabel[st] || st}</span></p>
                        ${st === 'rejected' && session.rejection_reason ? `<p class="rejection-reason-note"><strong>Reason:</strong> ${session.rejection_reason}</p>` : ''}
                        ${st === 'scheduled' ? '<p class="arrive-early-note">Please arrive at least 10 minutes before your scheduled time.</p>' : ''}
                    </div>
                    ${cancelBtn}
                </div>
            `;
        });

        sessionsList.innerHTML = html;

    } catch (error) {
        console.error('Error loading sessions:', error);
    }
}

// Load unavailable dates
async function loadUnavailableDates() {
    try {
        const { data: dates, error } = await supabase
            .from('counselling_unavailable_dates')
            .select('unavailable_date')
            .gte('unavailable_date', getManilaDateString())
            .order('unavailable_date', { ascending: true });

        if (error) throw error;

        unavailableDatesSet = new Set((dates || []).map(d => String(d.unavailable_date)));
        unavailableDatesLoadFailed = false;
        renderCalendar();

        const datesList = document.getElementById('unavailableDatesList');
        if (!datesList) return;
        
        if (!dates || dates.length === 0) {
            datesList.innerHTML = '<p class="no-dates">No unavailable dates currently set.</p>';
            return;
        }

        let html = '';
        dates.forEach(item => {
            const date = new Date(item.unavailable_date);
            const formattedDate = date.toLocaleDateString('en-US', { 
                weekday: 'short', 
                month: 'short', 
                day: 'numeric', 
                year: 'numeric' 
            });

            html += `<div class="unavailable-date">${formattedDate}</div>`;
        });

        datesList.innerHTML = html;

    } catch (error) {
        unavailableDatesLoadFailed = true;
        renderCalendar();
        console.error('Error loading unavailable dates:', error);
    }
}

// Read the durable cancellation ledger so deleting an old booking cannot restore
// a student's cancellation quota. The ledger exposes only each student's rows.
async function countStudentCancellations() {
    try {
        const { count, error } = await supabase
            .from('counselling_student_cancellations')
            .select('id', { count: 'exact', head: true })
            .eq('student_id', currentUser.id);
        if (error) return 0;
        return count || 0;
    } catch (_) {
        return 0;
    }
}

function counsellingAppointmentStart(session) {
    const date = String(session?.session_date || '');
    const [hourRaw, minuteRaw] = String(session?.time_slot || '').split(':');
    const hour = Number(hourRaw);
    const minute = Number(minuteRaw || 0);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(hour) || !Number.isInteger(minute)) {
        return new Date(NaN);
    }
    // The counselling schedule is stored in Asia/Manila local time (UTC+08:00).
    return new Date(`${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`);
}

// Can this booking still be cancelled by the student?
// Keep the same priority as the database: count limit first, then the 4-hour rule.
async function checkCancellationAllowed(session) {
    const used = await countStudentCancellations();
    if (used >= MAX_STUDENT_CANCELLATIONS) {
        return { ok: false, code: 'maximum' };
    }

    // The 4-hour notice rule applies to confirmed ('scheduled') sessions;
    // pending requests can still be withdrawn freely.
    if ((session.status || 'scheduled') === 'scheduled') {
        const appointmentStart = counsellingAppointmentStart(session).getTime();
        if (Number.isFinite(appointmentStart) && appointmentStart - Date.now() < MIN_CANCELLATION_NOTICE_HOURS * 60 * 60 * 1000) {
            return { ok: false, code: 'notice' };
        }
    }

    return { ok: true, used };
}

function showCancellationPolicyWarning(code, focusReturnTarget = document.activeElement) {
    const warning = CANCELLATION_POLICY_WARNINGS[code];
    if (!warning) return;
    if (typeof showAppAlert === 'function') showAppAlert(warning.title, warning.message, 'error');
    else CustomAlert.show(warning.title, warning.message, 'error');

    // Add dialog semantics and a visible red warning mark to the shared
    // profile-success alert design without introducing a second modal system.
    const overlay = document.getElementById('custom-alert-overlay');
    const dialog = overlay?.firstElementChild;
    const heading = dialog?.querySelector('h3');
    const message = dialog?.querySelector('p');
    const closeButton = dialog?.querySelector('#close-custom-alert');
    if (!overlay || !dialog || !heading || !message || !closeButton) return;

    const returnFocusTo = focusReturnTarget;
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    heading.id = 'cancellation-warning-title';
    message.id = 'cancellation-warning-message';
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.setAttribute('aria-describedby', message.id);
    overlay.setAttribute('aria-live', 'assertive');

    const warningMark = document.createElement('span');
    warningMark.textContent = '!';
    warningMark.setAttribute('aria-hidden', 'true');
    warningMark.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;margin-right:8px;border-radius:50%;background:#e74c3c;color:#fff;font-size:17px;font-weight:800;vertical-align:middle;';
    heading.prepend(warningMark);
    heading.style.display = 'flex';
    heading.style.alignItems = 'center';
    heading.style.justifyContent = 'center';

    const restoreFocus = () => window.setTimeout(() => returnFocusTo?.focus?.(), 320);
    const originalClose = closeButton.onclick;
    closeButton.onclick = event => {
        originalClose?.call(closeButton, event);
        restoreFocus();
    };
    overlay.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            CustomAlert.close();
            restoreFocus();
        } else if (event.key === 'Tab') {
            event.preventDefault();
            closeButton.focus();
        }
    });
    overlay.addEventListener('click', event => {
        if (event.target === overlay) restoreFocus();
    });
    closeButton.focus();
}

// Cancel a session — requires a reason, enforces the 2x / 4-hour policy
async function cancelSession(sessionId) {
    const requestKey = String(sessionId || '');
    if (!requestKey || cancellationRequestsInFlight.has(requestKey)) return;
    cancellationRequestsInFlight.add(requestKey);
    const cancelButton = document.activeElement;
    try {
        const { data: session, error: fetchErr } = await supabase
            .from('counselling_bookings')
            .select('id, user_id, session_date, time_slot, status')
            .eq('id', sessionId)
            .eq('user_id', currentUser.id)
            .maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!session) {
            CustomAlert.show('Error', 'Session not found.', 'error');
            return;
        }
        if (['cancelled', 'completed', 'rejected'].includes(session.status)) {
            CustomAlert.show('Already handled', 'This session can no longer be cancelled.', 'warning');
            await loadUserSessions();
            return;
        }

        const check = await checkCancellationAllowed(session);
        if (!check.ok) {
            showCancellationPolicyWarning(check.code, cancelButton);
            return;
        }

        const reason = await promptCancelReason();
        if (reason === null) return; // user dismissed
        if (!reason.trim()) {
            CustomAlert.show('Reason required', 'Please provide a reason for cancelling your session.', 'warning');
            return;
        }

        const { data: cancellationResult, error } = await supabase.rpc('gcfs_cancel_counselling_booking', {
            p_booking_id: String(sessionId),
            p_cancel_reason: reason.trim()
        });
        if (error) {
            const serverMessage = String(error.message || '');
            if (/GCFS_MAX_CANCELLATIONS/.test(serverMessage)) {
                showCancellationPolicyWarning('maximum', cancelButton);
                return;
            }
            if (/GCFS_CANCELLATION_WITHIN_FOUR_HOURS/.test(serverMessage)) {
                showCancellationPolicyWarning('notice', cancelButton);
                return;
            }
            throw error;
        }
        if (!cancellationResult?.ok) {
            if (cancellationResult?.code === 'maximum') {
                showCancellationPolicyWarning('maximum', cancelButton);
                return;
            }
            if (cancellationResult?.code === 'notice') {
                showCancellationPolicyWarning('notice', cancelButton);
                return;
            }
            if (cancellationResult?.code === 'not_cancellable') {
                CustomAlert.show('Already handled', 'This session can no longer be cancelled.', 'warning');
                await loadUserSessions();
                return;
            }
            if (cancellationResult?.code === 'reason_required') {
                CustomAlert.show('Reason required', 'Please provide a reason for cancelling your session.', 'warning');
                return;
            }
            if (cancellationResult?.code === 'not_allowed' || cancellationResult?.code === 'not_found') {
                CustomAlert.show('Session unavailable', 'This session cannot be cancelled from your account.', 'error');
                return;
            }
            throw new Error('The server could not confirm the cancellation request.');
        }

        await logCounsellingAudit('booking_cancelled', sessionId,
            `Student cancelled — reason: ${reason.trim()}`);

        // Let admins know a student cancelled (with the reason)
        const adminIds = await getAdminUserIds();
        const dateLabel = new Date(session.session_date + 'T00:00:00').toLocaleDateString('en-US', {
            weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
        });
        await Promise.all(adminIds.map(uid => insertNotification(
            uid,
            'counselling_booking_cancelled',
            'Counselling session cancelled',
            `${studentDisplayName(currentUser)} cancelled their session on ${dateLabel} at ${formatTime(session.time_slot)}. Reason: ${reason.trim()}`
        )));

        const cancellationsUsed = Number(cancellationResult.cancellations_used ?? ((check.used ?? 0) + 1));
        const remaining = Math.max(0, MAX_STUDENT_CANCELLATIONS - cancellationsUsed);
        CustomAlert.show(
            'Session cancelled',
            remaining > 0
                ? `Session cancelled successfully. You have ${remaining} cancellation${remaining === 1 ? '' : 's'} remaining.`
                : 'Session cancelled successfully. Note: you have used all allowed cancellations.',
            'success'
        );

        await loadUserSessions();

    } catch (error) {
        console.error('Error cancelling session:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to cancel session. Please try again.', 'error');
        }
    } finally {
        cancellationRequestsInFlight.delete(requestKey);
    }
}

// Admin: Load all bookings
async function loadAdminBookings() {
    try {
        const { data: bookings, error } = await supabase
            .from('counselling_bookings')
            .select(`
                *,
                user:users!counselling_bookings_user_id_fkey(full_name, username)
            `)
            .order('session_date', { ascending: false });

        if (error) throw error;

        const recorderIds = [...new Set((bookings || []).map(booking => booking.recorded_by).filter(Boolean))];
        if (recorderIds.length) {
            try {
                const { data: recorders } = await supabase
                    .from('users')
                    .select('id, full_name, username')
                    .in('id', recorderIds);
                const recorderById = new Map((recorders || []).map(user => [
                    user.id,
                    user.full_name || user.username || 'Administrator'
                ]));
                bookings.forEach(booking => {
                    booking.recorded_by_name = recorderById.get(booking.recorded_by) || 'Administrator';
                });
            } catch (recorderError) {
                console.warn('Could not load walk-in recorder names:', recorderError);
            }
        }

        const bookingsList = document.getElementById('bookingsList');
        
        if (!bookings || bookings.length === 0) {
            bookingsList.innerHTML = '<div class="empty-state"><p>No bookings found.</p></div>';
            return;
        }

        const statusLabel = {
            pending: 'Pending',
            scheduled: 'Scheduled',
            completed: 'Completed',
            cancelled: 'Cancelled',
            rejected: 'Rejected'
        };

        // Pending requests first, then upcoming scheduled, then the rest
        const statusOrder = { pending: 0, scheduled: 1, completed: 2, cancelled: 3, rejected: 4 };
        bookings.sort((a, b) => {
            const so = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
            if (so !== 0) return so;
            return new Date(a.session_date) - new Date(b.session_date);
        });

        adminBookingsCache = bookings;

        let html = '';
        bookings.forEach(booking => {
            const date = new Date(booking.session_date + 'T00:00:00');
            const formattedDate = date.toLocaleDateString('en-US', { 
                weekday: 'long', 
                year: 'numeric', 
                month: 'long', 
                day: 'numeric' 
            });

            const statusClass = booking.status || 'scheduled';
            const stLabel = statusLabel[statusClass] || statusClass;
            const isPending = statusClass === 'pending';
            
            const isWalkIn = booking.appointment_source === 'walk_in';
            const sourceBadge = isWalkIn
                ? '<span class="booking-source-badge walk-in">Walk-in</span>'
                : booking.appointment_source === 'online'
                    ? '<span class="booking-source-badge booked-online">Booked Online</span>'
                    : '';
            const referralLabel = booking.referral_type === 'referred' ? 'Referred' : 'Self-referred';
            const displayName = isWalkIn
                ? 'Walk-in appointment'
                : (booking.user?.full_name || booking.user?.username || 'Unknown User');

            html += `
                <div class="booking-card ${statusClass}">
                    <div class="booking-header">
                        <h4>${escapeHtml(displayName)}</h4>
                        <div class="booking-badges">${sourceBadge}<span class="status-badge ${statusClass}">${escapeHtml(stLabel)}</span></div>
                    </div>
                    <div class="booking-details">
                        ${isWalkIn ? `<p><strong>Recorded by:</strong> ${escapeHtml(booking.recorded_by_name || 'Administrator')}</p>
                        <p><strong>Referral type:</strong> ${referralLabel}</p>
                        ${booking.referral_type === 'referred' && booking.referred_by ? `<p><strong>Referred by:</strong> ${escapeHtml(booking.referred_by)}</p>` : ''}` : `<p><strong>Username:</strong> ${escapeHtml(booking.user?.username ? '@' + String(booking.user.username).replace(/^@+/, '') : 'Username not set')}</p>`}
                        <p><strong>Date:</strong> ${escapeHtml(formattedDate)}</p>
                        <p><strong>Time:</strong> ${escapeHtml(formatTime(booking.time_slot))}</p>
                        <p><strong>Topic:</strong> ${escapeHtml(booking.topic)}</p>
                        ${booking.notes ? `<p><strong>Notes:</strong> ${escapeHtml(booking.notes)}</p>` : ''}
                        ${booking.cancel_reason ? `<p><strong>Cancellation reason:</strong> ${escapeHtml(booking.cancel_reason)}</p>` : ''}
                        ${booking.rejection_reason ? `<p><strong>Rejection reason:</strong> ${escapeHtml(booking.rejection_reason)}</p>` : ''}
                        ${booking.cancelled_at ? `<p><strong>Cancelled:</strong> ${new Date(booking.cancelled_at).toLocaleString('en-US')}</p>` : ''}
                    </div>
                    <div class="booking-actions">
                        <button class="btn-copy" onclick="copyBookingDetails('${booking.id}')">Copy Details</button>
                        ${isPending ? `
                            <button class="btn-approve" onclick="adminApproveBooking('${booking.id}')">Approve</button>
                            <button class="btn-reject" onclick="adminRejectBooking('${booking.id}')">Reject</button>
                        ` : ''}
                        ${statusClass === 'scheduled' ? `<button class="btn-complete" onclick="adminCompleteBooking('${booking.id}')">Mark Complete</button>` : ''}
                        <button class="btn-remove-date" onclick="adminDeleteBooking('${booking.id}')">Delete</button>
                    </div>
                </div>
            `;
        });

        bookingsList.innerHTML = html;

    } catch (error) {
        console.error('Error loading admin bookings:', error);
        document.getElementById('bookingsList').innerHTML = '<div class="error">Failed to load bookings</div>';
    }
}

// Admin: Copy booking details to clipboard
async function copyBookingDetails(bookingId) {
    const booking = adminBookingsCache.find(b => b.id === bookingId);
    if (!booking) return;

    const date = new Date(booking.session_date + 'T00:00:00').toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    });
    const text = [
        'GC FitShare — Counselling Booking',
        `Student: ${booking.user?.full_name || booking.user?.username || 'Unknown'}`,
        `Username: ${booking.user?.username ? '@' + String(booking.user.username).replace(/^@+/, '') : 'Username not set'}`,
        `Date: ${date}`,
        `Time: ${formatTime(booking.time_slot)}`,
        `Topic: ${booking.topic}`,
        booking.notes ? `Notes: ${booking.notes}` : null,
        `Status: ${booking.status || 'scheduled'}`
    ].filter(Boolean).join('\n');

    try {
        await navigator.clipboard.writeText(text);
        CustomAlert.show('Copied', 'Booking details copied to clipboard.', 'success');
    } catch {
        CustomAlert.show('Copy failed', 'Could not copy to clipboard. Please copy manually.', 'error');
    }
}

// Admin: Cancel a booking
async function adminCancelBooking(bookingId) {
    if (!confirm('Are you sure you want to cancel this booking?')) {
        return;
    }

    try {
        const { error } = await supabase
            .from('counselling_bookings')
            .update({ status: 'cancelled' })
            .eq('id', bookingId);

        if (error) throw error;

        await logCounsellingAudit('booking_cancelled_admin', bookingId,
            'Admin cancelled the booking');

        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Success', 'Booking cancelled successfully.', 'success');
        }

        await loadAdminBookings();

    } catch (error) {
        console.error('Error cancelling booking:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to cancel booking. Please try again.', 'error');
        }
    }
}

// Admin: Approve a pending booking → notifies the student
async function adminApproveBooking(bookingId) {
    try {
        const { data: booking, error: fetchErr } = await supabase
            .from('counselling_bookings')
            .select('id, user_id, session_date, time_slot, topic, status')
            .eq('id', bookingId)
            .single();
        if (fetchErr) throw fetchErr;
        if (!booking || booking.status !== 'pending') {
            CustomAlert.show('Already handled', 'This request is no longer pending.', 'warning');
            await loadAdminBookings();
            return;
        }

        // Guard against double-booking at approval time
        const { data: other } = await supabase
            .from('counselling_bookings')
            .select('id')
            .eq('session_date', booking.session_date)
            .eq('time_slot', booking.time_slot)
            .in('status', ['pending', 'scheduled'])
            .neq('id', bookingId)
            .limit(1);

        if (other && other.length) {
            CustomAlert.show('Slot conflict', 'That date/time is already taken by another booking. Reject this request or ask the student to pick another slot.', 'warning');
            return;
        }

        const { error } = await supabase
            .from('counselling_bookings')
            .update({ status: 'scheduled', updated_at: new Date().toISOString() })
            .eq('id', bookingId);
        if (error) throw error;

        await logCounsellingAudit('booking_approved', bookingId,
            `Approved ${booking.session_date} ${booking.time_slot} for student`);

        const dateLabel = new Date(booking.session_date + 'T00:00:00').toLocaleDateString('en-US', {
            weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
        });
        await insertNotification(
            booking.user_id,
            'counselling_booking_approved',
            'Your counselling session was approved',
            `An Admin has approved your schedule. Your session is on ${dateLabel} at ${formatTime(booking.time_slot)}. Please go to the Guidance Office (Room 125, Main Building) in person and arrive at least 10 minutes early.`
        );

        CustomAlert.show('Approved', 'Booking approved — the student has been notified.', 'success');
        await loadAdminBookings();
    } catch (error) {
        console.error('Error approving booking:', error);
        CustomAlert.show('Error', 'Failed to approve booking. Please try again.', 'error');
    }
}

// Admin: Reject a pending booking → requires a reason, notifies the student
async function adminRejectBooking(bookingId) {
    try {
        const { data: booking, error: fetchErr } = await supabase
            .from('counselling_bookings')
            .select('id, user_id, session_date, time_slot, status')
            .eq('id', bookingId)
            .single();
        if (fetchErr) throw fetchErr;
        if (!booking || booking.status !== 'pending') {
            CustomAlert.show('Already handled', 'This request is no longer pending.', 'warning');
            await loadAdminBookings();
            return;
        }

        const reason = await promptAdminRejectReason();
        if (reason === null) return; // admin backed out

        let { error } = await supabase
            .from('counselling_bookings')
            .update({
                status: 'rejected',
                rejection_reason: reason,
                updated_at: new Date().toISOString()
            })
            .eq('id', bookingId);
        if (error && /column|schema cache/i.test(String(error.message || ''))) {
            // rejection_reason column missing — run SQL/032; reason still reaches the student.
            console.warn('rejection_reason column missing:', error.message);
            ({ error } = await supabase
                .from('counselling_bookings')
                .update({ status: 'rejected', updated_at: new Date().toISOString() })
                .eq('id', bookingId));
        }
        if (error) throw error;

        await logCounsellingAudit('booking_rejected', bookingId,
            `Rejected ${booking.session_date} ${booking.time_slot} — reason: ${reason}`);

        const dateLabel = new Date(booking.session_date + 'T00:00:00').toLocaleDateString('en-US', {
            weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
        });
        await insertNotification(
            booking.user_id,
            'counselling_booking_rejected',
            'Your counselling request was not approved',
            `Your requested session on ${dateLabel} at ${formatTime(booking.time_slot)} could not be approved.\n\nReason: ${reason}\n\nPlease book a different slot or contact the Guidance Office.`
        );

        CustomAlert.show('Rejected', 'Request rejected — the student has been notified with your reason.', 'success');
        await loadAdminBookings();
    } catch (error) {
        console.error('Error rejecting booking:', error);
        CustomAlert.show('Error', 'Failed to reject booking. Please try again.', 'error');
    }
}

// Admin: Permanently delete a booking (audit-logged)
async function adminDeleteBooking(bookingId) {
    const booking = adminBookingsCache.find(b => b.id === bookingId);
    if (!confirm('Permanently delete this booking record? This cannot be undone — it will be recorded in the audit log.')) {
        return;
    }

    try {
        await logCounsellingAudit('booking_deleted', bookingId,
            `Admin deleted booking${booking ? ` (${booking.session_date} ${booking.time_slot}, ${booking.user?.full_name || booking.user?.username || 'student'})` : ''}`);

        const { error } = await supabase
            .from('counselling_bookings')
            .delete()
            .eq('id', bookingId);
        if (error) throw error;

        CustomAlert.show('Deleted', 'Booking record deleted.', 'success');
        await loadAdminBookings();
    } catch (error) {
        console.error('Error deleting booking:', error);
        CustomAlert.show('Error', 'Failed to delete booking. Please try again.', 'error');
    }
}

// Admin: Mark booking as complete
async function adminCompleteBooking(bookingId) {
    try {
        const { error } = await supabase
            .from('counselling_bookings')
            .update({ status: 'completed' })
            .eq('id', bookingId);

        if (error) throw error;

        await logCounsellingAudit('booking_completed', bookingId, 'Marked as completed');

        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Success', 'Booking marked as complete.', 'success');
        }

        await loadAdminBookings();

    } catch (error) {
        console.error('Error completing booking:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to update booking. Please try again.', 'error');
        }
    }
}

// Admin: Add unavailable date
async function addUnavailableDate() {
    const dateInput = document.getElementById('unavailableDate');
    const date = dateInput.value;

    if (!date) {
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Please select a date.', 'error');
        }
        return;
    }

    try {
        const { error } = await supabase
            .from('counselling_unavailable_dates')
            .insert([{ unavailable_date: date }]);

        if (error) throw error;

        dateInput.value = '';
        updateGuidanceDatePickerLabel('unavailableDate');
        await loadUnavailableDates();
        await loadAdminUnavailableDates();
        await loadAdminUnavailableTimes();

        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Success', 'Date marked as unavailable.', 'success');
        }

    } catch (error) {
        console.error('Error adding unavailable date:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to add unavailable date. Please try again.', 'error');
        }
    }
}

// Admin: Load unavailable dates for admin view
async function loadAdminUnavailableDates() {
    try {
        const { data: dates, error } = await supabase
            .from('counselling_unavailable_dates')
            .select('*')
            .order('unavailable_date', { ascending: true });

        if (error) throw error;

        const list = document.getElementById('adminUnavailableList');
        
        if (!dates || dates.length === 0) {
            list.innerHTML = '<p class="no-dates">No unavailable dates set.</p>';
            return;
        }

        let html = '';
        dates.forEach(item => {
            const date = new Date(item.unavailable_date);
            const formattedDate = date.toLocaleDateString('en-US', { 
                weekday: 'short', 
                month: 'short', 
                day: 'numeric', 
                year: 'numeric' 
            });

            html += `
                <div class="unavailable-date-item">
                    <span>${formattedDate}</span>
                    <button class="btn-remove-date" onclick="removeUnavailableDate('${item.id}')">Remove</button>
                </div>
            `;
        });

        list.innerHTML = html;

    } catch (error) {
        console.error('Error loading admin unavailable dates:', error);
    }
}

// Admin: Block a specific time slot on a date
async function addUnavailableTime() {
    const dateInput = document.getElementById('unavailableTimeDate');
    const timeSelect = document.getElementById('unavailableTimeSlot');
    const date = dateInput?.value;
    const time = timeSelect?.value;

    if (!date || !time) {
        CustomAlert.show('Error', 'Please select both a date and a time slot.', 'error');
        return;
    }

    try {
        const { error } = await supabase
            .from('counselling_unavailable_times')
            .insert([{ unavailable_date: date, time_slot: time }]);

        if (error) {
            if (/duplicate key|unique constraint/i.test(String(error.message || ''))) {
                CustomAlert.show('Already blocked', 'That time slot is already blocked for this date.', 'warning');
                return;
            }
            throw error;
        }

        dateInput.value = '';
        updateGuidanceDatePickerLabel('unavailableTimeDate');
        timeSelect.value = '';
        await loadAdminUnavailableTimes();
        if (selectedDate === date) await loadBookedSlotsForDate(date);

        CustomAlert.show('Success', 'Time slot blocked.', 'success');
    } catch (error) {
        console.error('Error blocking time slot:', error);
        CustomAlert.show('Error', 'Failed to block time slot. Please try again.', 'error');
    }
}

// Admin: List blocked time slots
async function loadAdminUnavailableTimes() {
    const list = document.getElementById('adminUnavailableTimesList');
    if (!list) return;
    try {
        const { data: rows, error } = await supabase
            .from('counselling_unavailable_times')
            .select('*')
            .gte('unavailable_date', new Date().toISOString().split('T')[0])
            .order('unavailable_date', { ascending: true });

        if (error) throw error;

        if (!rows || rows.length === 0) {
            list.innerHTML = '<p class="no-dates">No blocked time slots.</p>';
            return;
        }

        list.innerHTML = rows.map(item => {
            const d = new Date(item.unavailable_date + 'T00:00:00').toLocaleDateString('en-US', {
                weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'
            });
            return `
                <div class="unavailable-date-item">
                    <span>${d} · ${formatTime(String(item.time_slot).slice(0, 5))}</span>
                    <button class="btn-remove-date" onclick="removeUnavailableTime('${item.id}')">Remove</button>
                </div>`;
        }).join('');
    } catch (error) {
        console.error('Error loading blocked times:', error);
        list.innerHTML = '<p class="no-dates">Could not load blocked times.</p>';
    }
}

// Admin: Remove a blocked time slot
async function removeUnavailableTime(id) {
    if (!confirm('Unblock this time slot?')) return;
    try {
        const { error } = await supabase
            .from('counselling_unavailable_times')
            .delete()
            .eq('id', id);
        if (error) throw error;
        await loadAdminUnavailableTimes();
        CustomAlert.show('Success', 'Time slot unblocked.', 'success');
    } catch (error) {
        console.error('Error removing blocked time:', error);
        CustomAlert.show('Error', 'Failed to remove blocked time. Please try again.', 'error');
    }
}

// Admin: Remove unavailable date
async function removeUnavailableDate(dateId) {
    if (!confirm('Are you sure you want to remove this unavailable date?')) {
        return;
    }

    try {
        const { error } = await supabase
            .from('counselling_unavailable_dates')
            .delete()
            .eq('id', dateId);

        if (error) throw error;

        await loadUnavailableDates();
        await loadAdminUnavailableDates();
        await loadAdminUnavailableTimes();

        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Success', 'Unavailable date removed.', 'success');
        }

    } catch (error) {
        console.error('Error removing unavailable date:', error);
        if (typeof CustomAlert !== 'undefined') {
            CustomAlert.show('Error', 'Failed to remove unavailable date. Please try again.', 'error');
        }
    }
}

// Admin: Audit log viewer
async function loadAuditLog() {
    const list = document.getElementById('auditLogList');
    if (!list) return;
    list.innerHTML = '<p class="no-dates">Loading…</p>';
    try {
        const { data: rows, error } = await supabase
            .from('counselling_audit_log')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error) throw error;

        if (!rows || rows.length === 0) {
            list.innerHTML = '<p class="no-dates">No audit entries yet.</p>';
            return;
        }

        list.innerHTML = rows.map(r => `
            <div class="audit-log-item">
                <div class="audit-log-head">
                    <span class="audit-action audit-action--${String(r.action || '').replace(/[^a-z_]/g, '')}">${escapeHtml(r.action === 'recorded_walk_in' ? 'Recorded Walk-in' : (r.action || 'event').replace(/_/g, ' '))}</span>
                    <span class="audit-time">${escapeHtml(new Date(r.created_at).toLocaleString('en-US'))}</span>
                </div>
                <div class="audit-log-meta">
                    <strong>${escapeHtml(r.actor_name || 'System')}</strong>
                    ${r.details ? ` — ${escapeHtml(r.details)}` : ''}
                </div>
            </div>`).join('');
    } catch (error) {
        console.error('Audit log load failed:', error);
        list.innerHTML = '<p class="no-dates">Could not load the audit log. Run SQL/028_counselling_audit_analytics.sql if it does not exist yet.</p>';
    }
}

// Switch admin tabs
function switchTab(tab) {
    // Update tab buttons
        document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    // Update tab content
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
    });

    document.getElementById(`${tab}Tab`).classList.add('active');

    // Load data for the tab
    if (tab === 'bookings') {
        loadAdminBookings();
    } else if (tab === 'availability') {
        loadAdminUnavailableDates();
        loadAdminUnavailableTimes();
    } else if (tab === 'audit') {
        loadAuditLog();
    }
}

// Remind the student once per booking when a session is coming up soon.
// Uses localStorage so it only pops once per booking per browser.
async function maybeNotifyUpcomingSessions() {
    if (isAdmin || !currentUser?.id) return;
    try {
        const soon = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
        const { data: sessions } = await supabase
            .from('counselling_bookings')
            .select('id, session_date, time_slot, status')
            .eq('user_id', currentUser.id)
            .eq('status', 'scheduled');

        const upcoming = (sessions || []).filter(s => {
            const [h, m] = String(s.time_slot || '0:0').split(':').map(Number);
            const start = new Date(`${s.session_date}T${String(h).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}:00`);
            return start.getTime() > Date.now() && start.getTime() <= soon.getTime();
        });

        for (const s of upcoming.slice(0, 1)) {
            const key = `gcfs_appt_reminded_${s.id}`;
            if (localStorage.getItem(key)) continue;
            localStorage.setItem(key, '1');
            const dateLabel = new Date(s.session_date + 'T00:00:00').toLocaleDateString('en-US', {
                weekday: 'long', month: 'long', day: 'numeric'
            });
            CustomAlert.show(
                'Upcoming session reminder',
                `You have a guidance counselling session on ${dateLabel} at ${formatTime(s.time_slot)}. Please go to the Guidance Office (Room 125, Main Building) in person and arrive at least 10 minutes early.`,
                'info'
            );
            break; // one reminder per page load is enough
        }
    } catch (e) {
        console.warn('Upcoming session reminder failed:', e);
    }
}

// Keep student and admin views synchronized in real time
function subscribeToBookingsRealtime() {
    try {
        if (!supabase || typeof supabase.channel !== 'function') return;
        supabase
            .channel('counselling_bookings_changes')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'counselling_bookings' },
                async () => {
                    if (isAdmin) {
                        await loadAdminBookings();
                    } else {
                        await loadUserSessions();
                        if (selectedDate) {
                            await loadBookedSlotsForDate(selectedDate);
                        }
                    }
                }
            )
            .subscribe();
    } catch (e) {
        console.warn('Realtime subscription skipped:', e);
    }
}

// Global functions for inline action buttons
window.copyBookingDetails = copyBookingDetails;
window.adminApproveBooking = adminApproveBooking;
window.adminRejectBooking = adminRejectBooking;
window.adminCancelBooking = adminCancelBooking;
window.adminCompleteBooking = adminCompleteBooking;
window.cancelSession = cancelSession;
window.removeUnavailableTime = removeUnavailableTime;
window.adminDeleteBooking = adminDeleteBooking;

// Initialize when DOM is loaded
document.addEventListener('DOMContentLoaded', initGuidanceCounselling);

// ─── Styled cancel-reason prompt (replaces native prompt()) ──────────────────
function promptCancelReason() {
    return new Promise((resolve) => {
        const modal = document.getElementById('cancelReasonModal');
        const input = document.getElementById('cancelReasonInput');
        if (!modal || !input) { resolve(null); return; }

        input.value = '';
        modal.classList.add('active');
        setTimeout(() => input.focus(), 50);

        const cleanup = (value) => {
            modal.classList.remove('active');
            confirmBtn.removeEventListener('click', onConfirm);
            backBtn.removeEventListener('click', onBack);
            closeBtn?.removeEventListener('click', onBack);
            resolve(value);
        };
        const onConfirm = () => {
            const v = input.value.trim();
            if (!v) {
                input.focus();
                input.style.borderColor = '#e74c3c';
                return;
            }
            cleanup(v);
        };
        const onBack = () => cleanup(null);
        const confirmBtn = document.getElementById('confirmCancelReasonBtn');
        const backBtn = document.getElementById('cancelReasonBackBtn');
        const closeBtn = document.getElementById('closeCancelReasonModal');
        confirmBtn?.addEventListener('click', onConfirm);
        backBtn?.addEventListener('click', onBack);
        closeBtn?.addEventListener('click', onBack);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onConfirm(); }
        });
    });
}

// ─── Styled admin reject-reason prompt ───────────────────────────────────────
function promptAdminRejectReason() {
    return new Promise((resolve) => {
        const modal = document.getElementById('adminRejectModal');
        const input = document.getElementById('adminRejectReasonInput');
        if (!modal || !input) { resolve(null); return; }

        input.value = '';
        input.style.borderColor = '';
        modal.classList.add('active');
        setTimeout(() => input.focus(), 50);

        const cleanup = (value) => {
            modal.classList.remove('active');
            confirmBtn.removeEventListener('click', onConfirm);
            backBtn.removeEventListener('click', onBack);
            closeBtn?.removeEventListener('click', onBack);
            resolve(value);
        };
        const onConfirm = () => {
            const v = input.value.trim();
            if (!v) {
                input.focus();
                input.style.borderColor = '#e74c3c';
                return;
            }
            cleanup(v);
        };
        const onBack = () => cleanup(null);
        const confirmBtn = document.getElementById('confirmAdminRejectBtn');
        const backBtn = document.getElementById('adminRejectBackBtn');
        const closeBtn = document.getElementById('closeAdminRejectModal');
        confirmBtn?.addEventListener('click', onConfirm);
        backBtn?.addEventListener('click', onBack);
        closeBtn?.addEventListener('click', onBack);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onConfirm(); }
        });
    });
}
