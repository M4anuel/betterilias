import { t, useLanguage } from '../lib/i18n';
import React, { useMemo } from 'react';
import { X, Edit3, ChevronLeft, ChevronRight, LayoutGrid, Library, Users, Calendar, Layers } from 'lucide-react';
import { CourseItem, SidebarDefaultNavItem } from '../types';
import { cache } from '../lib/cache';
import { CourseAssignmentTarget, useCourseAssignmentTargets } from '../lib/courseTree';
import { CourseIcon } from './CourseIcon';
import { SidebarPin, activeSidebarPin, podcastPinRefId, useSidebarPins } from '../lib/sidebarPins';
import { SidebarPinButton } from './SidebarPinButton';
import { SIDEBAR_COLLAPSED_WIDTH } from './SidebarResizer';
import { getSemesterOption } from '../lib/semesterUtils';

interface SidebarProps {
  width?: number;
  onSelectPin: (pin: SidebarPin) => void;
  isMobile?: boolean;
  semester: string;
  courses: CourseItem[];
  selectedCourseId: string | null;
  onSelectCourse: (refId: string) => void;
  onSelectCourseAssignment?: (courseRefId: string, target: CourseAssignmentTarget) => void;
  onSelectSemesterOverview: () => void;
  onSelectRepository: () => void;
  isRepositorySelected: boolean;
  onSelectMyCourses: () => void;
  isMyCoursesSelected: boolean;
  onSelectCalendar?: () => void;
  isCalendarSelected?: boolean;
  onSelectUnisport?: () => void;
  isUnisportSelected?: boolean;
  onSelectRequests?: () => void;
  isRequestsSelected?: boolean;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  onOpenNicknameModal: () => void;
  nicknamesVersion: number; // Increment to trigger re-render of nicknames, icons & order
}

export const Sidebar: React.FC<SidebarProps> = ({
  width = 256,
  onSelectPin,
  isMobile,
  semester,
  courses,
  selectedCourseId,
  onSelectCourse,
  onSelectCourseAssignment,
  onSelectSemesterOverview,
  onSelectRepository,
  isRepositorySelected,
  onSelectMyCourses,
  isMyCoursesSelected,
  onSelectCalendar,
  isCalendarSelected = false,
  onSelectUnisport,
  isUnisportSelected = false,
  onSelectRequests,
  isRequestsSelected = false,
  isCollapsed,
  onToggleCollapse,
  onOpenNicknameModal,
  nicknamesVersion,
}) => {
  const language = useLanguage();
  const { pins } = useSidebarPins();
  const activePin = activeSidebarPin(pins, selectedCourseId);
  const visibleCourses = [...courses];
  for (const pin of pins) {
    if (!visibleCourses.some(course => course.ref_id === pin.courseId)) {
      visibleCourses.push({ ref_id: pin.courseId, title: pin.courseTitle, url: '', item_type: 'crs' });
    }
  }
  const assignmentTargets = useCourseAssignmentTargets(visibleCourses);

  // Check if a custom user ordering exists
  const customOrder = useMemo(() => {
    return cache.getSidebarOrder(semester);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nicknamesVersion, courses, semester]);

  // Group by subject when in default mode (no custom ordering)
  const groupedBySubject = useMemo(() => {
    const map = new Map<string, CourseItem[]>();
    const positions = new Map((customOrder || []).filter(item => item.type === 'course').map((item, index) => [item.id, index]));
    const ordered = [...visibleCourses].sort((a, b) => (positions.get(a.ref_id) ?? Infinity) - (positions.get(b.ref_id) ?? Infinity));
    for (const course of ordered) {
      const subject = (course.subject && course.subject.trim()) || t('Sonstige');
      if (!map.has(subject)) {
        map.set(subject, []);
      }
      map.get(subject)!.push(course);
    }
    return map;
  }, [courses, pins, language, customOrder]);

  // Every row keeps its geometry and inherits one foreground colour. Wrapping
  // icons also avoids the global SVG-only button centering rule during collapse.
  const rowClass = (selected: boolean) => `sidebar-navigation-row group flex h-11 min-h-11 min-w-0 items-center gap-3 overflow-hidden rounded-xl py-2 text-left text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] cursor-pointer ${isCollapsed ? 'mx-auto w-11 justify-center px-0' : 'w-full flex-1 pl-[14px] pr-4'} ${
    selected ? '' : 'text-slate-700 hover:bg-slate-100/80 hover:text-[var(--accent)] dark:text-slate-200 dark:hover:bg-slate-800/80'
  }`;
  const selectedStyle = { backgroundColor: 'var(--accent-light)', color: 'var(--accent)' };
  const icon = (content: React.ReactNode) => <span className="sidebar-icon flex h-4 w-4 shrink-0 items-center justify-center">{content}</span>;
  const renderNavigation = (key: string, title: string, iconName: string, selected: boolean, onClick: () => void) => (
    <button key={key} type="button" onClick={onClick} title={title} aria-label={title}
      aria-current={selected ? 'page' : undefined} className={rowClass(selected)} style={selected ? selectedStyle : undefined}>
      {icon(<CourseIcon iconName={iconName} className="h-4 w-4" />)}
      {!isCollapsed && <span className="min-w-0 truncate whitespace-nowrap leading-tight">{title}</span>}
    </button>
  );
  const renderCourseButton = (course: CourseItem) => {
    const displayName = cache.getDisplayName(course.ref_id, course.title);
    const isSelected = selectedCourseId === course.ref_id && !activePin;
    const assignmentTarget = assignmentTargets[course.ref_id];
    const quickLinkLabel = assignmentTarget
      ? t('course.quick_assignments_aria', { course: displayName, target: assignmentTarget.title })
      : '';
    const quickLinkTitle = assignmentTarget
      ? t('course.quick_assignments_title', { target: assignmentTarget.title })
      : '';

    return (
      <div key={course.ref_id} data-sidebar-course={course.ref_id}>
        <div className="flex min-w-0 items-center gap-1">
          <button type="button" onClick={() => onSelectCourse(course.ref_id)}
            className={rowClass(isSelected)} style={isSelected ? selectedStyle : undefined}
            aria-label={displayName} aria-current={isSelected ? 'page' : undefined} title={course.title}>
            {icon(<CourseIcon iconName={cache.getCourseIcon(course.ref_id, course)} className="h-4 w-4" />)}
            {!isCollapsed && <span className="min-w-0 flex-1 overflow-hidden text-left">
              <span className="block truncate whitespace-nowrap text-xs font-semibold leading-tight">{displayName}</span>
              {displayName !== course.title && <span className={`block truncate whitespace-nowrap text-[10px] leading-tight ${isSelected ? 'opacity-75' : 'text-slate-400 dark:text-slate-400'}`}>
                {course.title.split(':')[0]}
              </span>}
            </span>}
          </button>
          {!isCollapsed && assignmentTarget && onSelectCourseAssignment && (
            <button
              type="button"
              data-sidebar-assignment-link={course.ref_id}
              onClick={() => onSelectCourseAssignment(course.ref_id, assignmentTarget)}
              aria-label={quickLinkLabel}
              title={quickLinkTitle}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-indigo-600 transition-colors hover:bg-indigo-50 hover:text-indigo-700 focus-visible:outline-2 focus-visible:outline-[var(--accent)] cursor-pointer dark:text-indigo-400 dark:hover:bg-indigo-950/50 dark:hover:text-indigo-300"
            >
              <Layers className="h-4 w-4" />
            </button>
          )}
        </div>
        {!isCollapsed && pins.filter(pin => pin.courseId === course.ref_id).map(pin => {
          const active = activePin?.id === pin.id;
          const external = new URL(pin.href, location.href).origin !== location.origin;
          const pinClass = 'sidebar-pin-link flex min-h-11 min-w-0 flex-1 items-center rounded-lg px-2 text-left text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-[var(--accent)]';
          return <div key={pin.id} className="ml-5 flex min-w-0 items-center border-l border-slate-200 pl-1 dark:border-slate-700">
            {podcastPinRefId(pin) ? <button type="button" title={pin.title} aria-haspopup="dialog" className={pinClass} onClick={() => onSelectPin(pin)}>
              <span className="truncate">{pin.title}</span>
            </button> : <a href={pin.href} title={pin.title} aria-current={active ? 'page' : undefined}
              target={external ? '_blank' : undefined} rel={external ? 'noreferrer' : undefined}
              style={active ? selectedStyle : undefined}
              className={pinClass}
              onClick={event => {
                if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                if (new URL(pin.href, location.href).origin !== location.origin) return;
                event.preventDefault(); onSelectPin(pin);
              }}><span className="truncate">{pin.title}</span></a>}
            <SidebarPinButton pin={pin} sidebar />
          </div>;
        })}
      </div>
    );
  };
  const renderDivider = (key: string, title: string, custom: boolean) => (
    <div key={key} title={title} className={`flex shrink-0 items-center overflow-hidden ${isCollapsed ? 'justify-center' : 'px-3.5'} ${custom ? 'h-8' : 'h-7'}`}>
      {isCollapsed ? <span className={`h-px w-6 shrink-0 rounded-full ${custom ? 'bg-[var(--accent)] opacity-60' : 'bg-slate-200 dark:bg-slate-700'}`} />
        : <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className={`min-w-0 truncate whitespace-nowrap text-[10px] font-bold uppercase tracking-wider ${custom ? 'text-[var(--accent)]' : 'text-slate-400 dark:text-slate-400'}`}>{title}</span>
          <span className="h-px min-w-2 flex-1 bg-slate-200 dark:bg-slate-800" />
        </span>}
    </div>
  );
  const isSemesterSelected = selectedCourseId === null && !isRepositorySelected && !isMyCoursesSelected && !isCalendarSelected && !isRequestsSelected && !isUnisportSelected;
  const hiddenNavItems = useMemo(() => new Set(cache.getHiddenSidebarNavItems(semester)), [nicknamesVersion, semester]);
  const semesterOption = useMemo(() => (semester ? getSemesterOption(semester) : null), [semester, language]);
  const semesterLabel = semesterOption ? semesterOption.short : semester;
  const semesterFull = semesterOption ? semesterOption.full : semester;

  const renderDefaultNavItem = (id: SidebarDefaultNavItem) => {
    if (hiddenNavItems.has(id)) return null;
    const title = cache.getNavDisplayName(id);
    const iconName = cache.getNavIcon(id);
    switch (id) {
      case 'semester':
        return renderNavigation('nav_semester', title, iconName, isSemesterSelected, onSelectSemesterOverview);
      case 'calendar':
        if (!onSelectCalendar) return null;
        return renderNavigation('nav_calendar', title, iconName, isCalendarSelected, onSelectCalendar);
      case 'my_courses':
        return renderNavigation('nav_my_courses', title, iconName, isMyCoursesSelected, onSelectMyCourses);
      case 'unisport':
        return onSelectUnisport ? renderNavigation('nav_unisport', title, iconName, isUnisportSelected, onSelectUnisport) : null;
      case 'feature_requests':
        return onSelectRequests ? renderNavigation('nav_feature_requests', title, iconName, isRequestsSelected, onSelectRequests) : null;
      case 'repository':
        return renderNavigation('nav_repository', title, iconName, isRepositorySelected, onSelectRepository);
      default:
        return null;
    }
  };

  const defaultNavItems: { id: SidebarDefaultNavItem; type: 'nav' }[] = [
    { id: 'semester', type: 'nav' },
    { id: 'calendar', type: 'nav' },
    { id: 'my_courses', type: 'nav' },
    { id: 'repository', type: 'nav' },
    { id: 'feature_requests', type: 'nav' },
    { id: 'unisport', type: 'nav' },
  ];
  const hasCustomOrder = customOrder !== null && customOrder.length > 0;
  const placedCourses = new Set<string>();
  const placedNav = new Set<string>();

  return <aside data-sidebar-collapsed={isCollapsed} style={{ width: isMobile ? '100%' : isCollapsed ? SIDEBAR_COLLAPSED_WIDTH : width }} className="relative flex h-full min-h-0 shrink-0 select-none flex-col overflow-hidden border-r border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200">
    <div className={`flex ${isMobile ? 'h-14 px-3' : 'h-9 px-2.5'} shrink-0 items-center gap-2 overflow-hidden border-b border-slate-100 dark:border-slate-800 ${isCollapsed ? 'justify-center' : 'justify-between'}`}>
      {!isCollapsed && <span title={semesterFull} className="min-w-0 truncate whitespace-nowrap text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-400">{semesterLabel}</span>}
      <button type="button" onClick={onToggleCollapse}
        className={`${isCollapsed ? '' : 'ml-auto'} flex ${isMobile ? 'h-11 w-11' : 'h-7 w-7'} shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 cursor-pointer dark:hover:bg-slate-800 dark:hover:text-slate-200`}
        aria-label={isMobile ? t('Schliessen') : isCollapsed ? t('Seitenleiste ausklappen') : t('Seitenleiste einklappen')}
        title={isMobile ? t('Schliessen') : isCollapsed ? t('Seitenleiste ausklappen') : t('Seitenleiste einklappen')}>
        {isMobile ? <X className="h-5 w-5" /> : isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
      </button>
    </div>
    <nav aria-label={t('Meine Vorlesungen')} className="min-h-0 flex-1 space-y-1 overflow-x-hidden overflow-y-auto px-3 py-2">
      {hasCustomOrder ? (
        <div className="space-y-1">
          {defaultNavItems.filter(item => !customOrder.some(c => c.type === 'nav' && c.id === item.id)).map(item => {
            placedNav.add(item.id);
            return renderDefaultNavItem(item.id);
          })}
          {customOrder.map(item => {
            if (item.type === 'section') return renderDivider(item.id, item.title || t('Abschnittsname'), true);
            if (item.type === 'nav') {
              placedNav.add(item.id);
              return renderDefaultNavItem(item.id as SidebarDefaultNavItem);
            }
            const course = visibleCourses.find(candidate => candidate.ref_id === item.id);
            if (!course || placedCourses.has(course.ref_id)) return null;
            placedCourses.add(course.ref_id);
            return renderCourseButton(course);
          })}
          {visibleCourses.filter(course => !placedCourses.has(course.ref_id)).map(renderCourseButton)}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="space-y-1">
            {defaultNavItems.map(item => renderDefaultNavItem(item.id))}
          </div>
          {Array.from(groupedBySubject.entries()).map(([subject, subjectCourses]) => <div key={subject} className="space-y-1">
            {renderDivider(subject, subject, false)}
            {subjectCourses.map(renderCourseButton)}
          </div>)}
        </div>
      )}
    </nav>
    <div className="flex h-16 shrink-0 items-center justify-center border-t border-slate-100 px-2 dark:border-slate-800">
      <button type="button" onClick={onOpenNicknameModal} aria-label={t('Vorlesungen anpassen')} title={t('Vorlesungen anpassen')}
        className={`flex h-11 ${isCollapsed ? 'w-11 shrink-0' : 'w-full'} min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-slate-200 text-[11px] font-semibold text-slate-600 transition-colors hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800`}>
        {icon(<Edit3 className="h-4 w-4" />)}
        {!isCollapsed && <span className="min-w-0 truncate whitespace-nowrap">{t('Vorlesungen anpassen')}</span>}
      </button>
    </div>
  </aside>;
};
