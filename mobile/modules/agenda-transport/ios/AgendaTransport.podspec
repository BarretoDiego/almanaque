Pod::Spec.new do |s|
  s.name = 'AgendaTransport'
  s.version = '0.1.0'
  s.summary = 'HTTPS transport for Agenda pairing and synchronization'
  s.license = 'AGPL-3.0-or-later'
  s.author = 'Agenda contributors'
  s.homepage = 'https://github.com/BarretoDiego/agenda'
  s.source = { :git => 'https://github.com/BarretoDiego/agenda.git' }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
