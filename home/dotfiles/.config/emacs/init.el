;; -*- lexical-binding: t; -*-
;; Guix provides packages via home/packages.scm; elsewhere (e.g. FreeBSD) fetch them.
(unless (file-directory-p "/gnu/store")
  (require 'package)
  (add-to-list 'package-archives '("melpa" . "https://melpa.org/packages/") t)
  (package-initialize)
  ;; Not on any package archive.
  (dolist (spec '((info+ :url "https://github.com/emacsmirror/info-plus")
                  (eglot-booster :url "https://github.com/jdtsmith/eglot-booster")
                  (docker-compose-mode :url "https://github.com/meqif/docker-compose-mode")))
    (unless (package-installed-p (car spec)) (package-vc-install spec)))
  (setq use-package-always-ensure t))

;; load org-formatted config
(require 'org)
(org-babel-load-file (concat user-emacs-directory "config.org"))

